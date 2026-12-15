package cool.autoloop.console.notify;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

import cool.autoloop.console.push.AutoLoopPushService;

/**
 * 顶层限定通道（AutoLoopBridge WebMessageListener）分发的 AutoloopNotify 原生动作实现，不再直接注入 WebView 子帧。
 * 主线程执行 notify/cancel/clearNotifications/pruneNotifications/onReply/setBadge/setReplyContext；
 * onReply 注册 JS 回调名，直复到达时由插件回拨该回调，供 H5 更新本地状态。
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

  /**
   * clearNotifications({kind, ids, origin})：撤销当前控制台指定会话/卡片的通知（notify-clear-on-read）。两路都撤：
   * HMS 系统推送按 tag（服务端 kind:来源摘要+id 摘要）遍历本应用已展示通知 cancel(tag, id)；
   * 存活期本地通知按 descriptor.id（kind:id）的 hashCode cancel。任何异常静默，不影响主流程。
   */
  @JavascriptInterface
  public void clearNotifications(String options) {
    main.post(() -> {
      try {
        JSONObject json = new JSONObject(options);
        String kind = json.optString("kind", "");
        String origin = json.optString("origin", "");
        JSONArray ids = json.optJSONArray("ids");
        if (kind.isEmpty() || ids == null) return;
        android.app.NotificationManager nm = NotifyChannels.manager(plugin.getContext());
        if (nm == null) return;
        Set<String> tags = new HashSet<>();
        for (int i = 0; i < ids.length(); i++) {
          String id = ids.optString(i, "");
          if (id.isEmpty()) continue;
          tags.add(AutoLoopPushService.notifyTag(kind, id, origin));
          nm.cancel((kind + ":" + id).hashCode());
        }
        cancelTagged(nm, tags, null, null, null);
      } catch (Exception ignored) { /* 撤销失败不影响通知与角标主流程 */ }
    });
  }

  /**
   * pruneNotifications({keep: {kind: [仍开放的 id]}, origin})：回前台/启动时一次性清理——按 tag 撤销 keep 里列出类型中
   * 已不在开放集合的推送通知（App 被杀期间处理过的项在此降级清理）。未列出的类型（如会话回复）不动。
   * 只动 tag 前缀为 kind:<当前控制台摘要> 的通知：一部手机绑多台控制台时，其他控制台的通知不动；缺 origin 不清理。
   */
  @JavascriptInterface
  public void pruneNotifications(String options) {
    main.post(() -> {
      try {
        JSONObject json = new JSONObject(options);
        JSONObject keep = json.optJSONObject("keep");
        String origin = json.optString("origin", "");
        if (keep == null) return;
        if (origin.isEmpty()) return;
        String source = AutoLoopPushService.sourceDigest(origin);
        if (source.isEmpty()) return;
        android.app.NotificationManager nm = NotifyChannels.manager(plugin.getContext());
        if (nm == null) return;
        Set<String> kinds = new HashSet<>();
        Set<String> kept = new HashSet<>();
        java.util.Iterator<String> it = keep.keys();
        while (it.hasNext()) {
          String kind = it.next();
          JSONArray ids = keep.optJSONArray(kind);
          if (ids == null) continue;
          kinds.add(kind);
          for (int i = 0; i < ids.length(); i++) kept.add(AutoLoopPushService.notifyTag(kind, ids.optString(i, ""), origin));
        }
        cancelTagged(nm, null, kinds, kept, source);
      } catch (Exception ignored) { /* 清理失败不影响主流程 */ }
    });
  }

  /** 遍历本应用已展示通知（API 23+）：tags 命中即撤，或 tag 以 kind:source 开头（kind 属于 kinds）且不在 kept 中即撤。 */
  private static void cancelTagged(android.app.NotificationManager nm, Set<String> tags, Set<String> kinds, Set<String> kept, String source) {
    if (android.os.Build.VERSION.SDK_INT < 23) return;
    for (android.service.notification.StatusBarNotification item : nm.getActiveNotifications()) {
      String tag = item.getTag();
      if (tag == null) continue;
      boolean hit = tags != null && tags.contains(tag);
      if (!hit && kinds != null) {
        int colon = tag.indexOf(':');
        hit = colon > 0 && kinds.contains(tag.substring(0, colon))
            && tag.startsWith(tag.substring(0, colon + 1) + source) && !kept.contains(tag);
      }
      if (hit) nm.cancel(tag, item.getId());
    }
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
