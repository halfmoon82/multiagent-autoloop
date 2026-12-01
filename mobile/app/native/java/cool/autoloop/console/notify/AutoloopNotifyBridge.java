package cool.autoloop.console.notify;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;

import org.json.JSONObject;

/**
 * window.AutoloopNotify 的原生实现。JS 侧传 JSON 字符串，@JavascriptInterface 方法
 * 切回主线程执行 notify/cancel/onReply/setBadge/setReplyContext；onReply 注册 JS 回调名，
 * 直复到达时由桥回拨该回调，供 H5 更新本地状态。
 * 2026-12-01 起常驻保活移除（decision-remove-keepalive-20261201）：不再有 start/stop 前台服务；
 * setReplyContext 下发直复上下文（设备令牌+基址），供 RemoteInput 直复回写答案。
 */
final class AutoloopNotifyBridge {
  private final AutoLoopNotifications plugin;
  private final Handler main = new Handler(Looper.getMainLooper());

  AutoloopNotifyBridge(AutoLoopNotifications plugin) {
    this.plugin = plugin;
  }

  /** setReplyContext(optionsJson)：下发/清除直复上下文 {deviceToken, baseUrl}；空值表示清除（未绑定/关闭偏好/401）。 */
  @JavascriptInterface
  public void setReplyContext(String options) {
    main.post(() -> {
      try {
        JSONObject json = new JSONObject(options);
        String token = json.optString("deviceToken", "");
        String base = json.optString("baseUrl", "");
        SharedPreferences.Editor editor = plugin.getContext()
            .getSharedPreferences(NotifyChannels.PREFS, Context.MODE_PRIVATE).edit();
        if (token.isEmpty() || base.isEmpty()) {
          editor.remove(NotifyChannels.KEY_DEVICE_TOKEN).remove(NotifyChannels.KEY_BASE_URL);
        } else {
          editor.putString(NotifyChannels.KEY_DEVICE_TOKEN, token).putString(NotifyChannels.KEY_BASE_URL, base);
        }
        editor.apply();
      } catch (Exception ignored) { /* 参数非法则保持原上下文 */ }
    });
  }

  /** notify(descriptorJson)：按 H5 descriptor 发一条系统通知（待办/节点完成/会话回复/待我允许）。 */
  @JavascriptInterface
  public void notify(String descriptor) {
    main.post(() -> {
      try {
        JSONObject data = new JSONObject(descriptor);
        // descriptor.kind 是 JS 契约值（todo / node-done / session-reply / permission-request），映射到对应通知渠道。
        String kind = data.optString("kind", "todo");
        String channel = "todo".equals(kind) ? NotifyChannels.CHANNEL_TODO
            : ("session-reply".equals(kind) || "permission-request".equals(kind)) ? NotifyChannels.CHANNEL_SESSION
            : NotifyChannels.CHANNEL_NODE_DONE;
        // 与 onMessageReceived 共用 kind:id:revision 键和持久化集合：进程重启后不重复，
        // 两条存活路径（H5 转发、推送 data 消息）对同一事项也只发一次。
        String key = data.optString("key", data.optString("id", ""));
        if (!NotifyChannels.claimPersistent(plugin.getContext(), key)) return; // 同一事项不重复通知
        NotifyChannels.postDescriptor(plugin.getContext(), data, channel);
      } catch (Exception ignored) { /* descriptor 非法则不发通知 */ }
    });
  }

  /** cancel(id)：按 id 撤销一条系统通知。 */
  @JavascriptInterface
  public void cancel(String id) {
    if (id == null) return;
    main.post(() -> {
      NotificationManagerHolder.cancel(plugin.getContext(), id.hashCode());
    });
  }

  /** onReply(callbackName)：注册 JS 回调名；直复到达后由插件回拨，携带 cardId 与答案。 */
  @JavascriptInterface
  public void onReply(String callbackName) {
    if (callbackName == null || callbackName.trim().isEmpty()) return;
    main.post(() -> plugin.setReplyCallback(callbackName.trim()));
  }

  /** setActiveSession(id)：H5 进入/离开会话详情页时同步，空串表示不在任何会话详情。 */
  @JavascriptInterface
  public void setActiveSession(String id) {
    AppVisibility.setActiveSession(id);
  }

  /** takeLaunchRoute()：取走冷启动时暂存的通知点击路由 JSON（只取一次），无则返回空串。 */
  @JavascriptInterface
  public String takeLaunchRoute() {
    return AutoLoopNotifications.takeLaunchRoute();
  }

  /** setBadge(count)：设置桌面角标数量（开放待办+未决权限，随处理清零），走华为官方 ContentResolver.call 角标接口。 */
  @JavascriptInterface
  public void setBadge(int count) {
    main.post(() -> NotifyChannels.setBadge(plugin.getContext(), count));
  }

  /** 取消通知的薄封装，避免桥类直接依赖 android.app 之外的管理器类型。 */
  private static final class NotificationManagerHolder {
    static void cancel(Context ctx, int id) {
      android.app.NotificationManager nm = NotifyChannels.manager(ctx);
      if (nm != null) nm.cancel(id);
    }
  }
}
