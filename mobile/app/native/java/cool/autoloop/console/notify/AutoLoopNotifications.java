package cool.autoloop.console.notify;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

/**
 * 通知 Capacitor 插件：load() 注入 window.AutoloopNotify 并申请 Android 13+ 通知权限。
 * 2026-12-01 起常驻保活移除（decision-remove-keepalive-20261201）：不再有前台服务重启与电池优化引导；
 * 存活本地通知由 H5 转发与推送 onMessageReceived 两路产出，杀 App 场景由华为系统推送直接展示。
 */
@CapacitorPlugin(name = "AutoloopNotifications")
public class AutoLoopNotifications extends Plugin {
  private static final int REQ_POST_NOTIFICATIONS = 71;

  private static volatile AutoLoopNotifications instance;
  private volatile String replyCallback;
  // 冷启动点击路由：load() 时 WebView 页面还没加载完，直接派发事件会丢，暂存给 H5 挂载后经 takeLaunchRoute 取走。
  private static volatile String pendingLaunchRoute = "";

  @Override
  public void load() {
    super.load();
    instance = this;

    // 注入 window.AutoloopNotify：JS 全局对象暴露 notify/cancel/onReply/setBadge/setReplyContext。
    getBridge().getWebView().addJavascriptInterface(
        new AutoloopNotifyBridge(this), "AutoloopNotify");

    requestNotificationsPermission();
    dispatchLaunchRoute(getActivity() != null ? getActivity().getIntent() : null);
  }

  /** Android 13+ 运行时请求 POST_NOTIFICATIONS，未授权时系统通知不会显示。 */
  private void requestNotificationsPermission() {
    if (Build.VERSION.SDK_INT >= 33) {
      if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
          != PackageManager.PERMISSION_GRANTED) {
        ActivityCompat.requestPermissions(getActivity(),
            new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
      }
    }
  }

  @Override
  protected void handleOnStart() { AppVisibility.setForeground(true); }

  @Override
  protected void handleOnResume() { AppVisibility.setForeground(true); }

  @Override
  protected void handleOnPause() { AppVisibility.setForeground(false); }

  @Override
  protected void handleOnStop() { AppVisibility.setForeground(false); }

  @Override
  protected void handleOnNewIntent(Intent intent) {
    super.handleOnNewIntent(intent);
    dispatchLaunchRoute(intent);
  }

  /**
   * 点击通知拉起 App 时带的路由（页面 + 会话/卡片 id）：暂存一份供冷启动的 H5 来取，同时回拨事件给已就绪的 H5。
   * 读过即从 Intent 移除，Activity 重建或 load() 再次读取同一 Intent 时不重复跳转。
   */
  private void dispatchLaunchRoute(Intent intent) {
    if (intent == null) return;
    String page = intent.getStringExtra(NotifyChannels.EXTRA_ROUTE_PAGE);
    if (page == null || page.isEmpty()) return;
    JSONObject route = new JSONObject();
    try {
      route.put("page", page);
      route.put("sessionId", intent.getStringExtra(NotifyChannels.EXTRA_ROUTE_SESSION));
      route.put("cardId", intent.getStringExtra(NotifyChannels.EXTRA_ROUTE_CARD));
    } catch (Exception ignored) { return; }
    intent.removeExtra(NotifyChannels.EXTRA_ROUTE_PAGE);
    intent.removeExtra(NotifyChannels.EXTRA_ROUTE_SESSION);
    intent.removeExtra(NotifyChannels.EXTRA_ROUTE_CARD);
    pendingLaunchRoute = route.toString();
    String js = "window.dispatchEvent(new CustomEvent('autoloop:notify-open',{detail:" + route + "}));";
    getBridge().getWebView().post(() -> getBridge().getWebView().evaluateJavascript(js, null));
  }

  /** H5 取走暂存的点击路由（只取一次），无则返回空串。 */
  static String takeLaunchRoute() {
    String route = pendingLaunchRoute;
    pendingLaunchRoute = "";
    return route == null ? "" : route;
  }

  @PluginMethod
  public void setBadge(PluginCall call) {
    NotifyChannels.setBadge(getContext(), call.getInt("count", 0));
    call.resolve();
  }

  /** 注册 H5 直复回调名；仅接受合法 JS 标识符，避免拼接执行任意脚本。 */
  void setReplyCallback(String callbackName) {
    if (callbackName == null || !callbackName.matches("[A-Za-z_$][A-Za-z0-9_$]*")) return;
    this.replyCallback = callbackName;
  }

  /** 直复到达后回拨 H5，使其能同步本地待办/角标状态。 */
  static void onReplyReceived(String cardId, String answer) {
    AutoLoopNotifications self = instance;
    if (self == null || self.replyCallback == null) return;
    String js = "if (typeof window." + self.replyCallback + " === 'function') window."
        + self.replyCallback + "(" + JSONObject.quote(cardId) + ", " + JSONObject.quote(answer) + ");";
    self.getBridge().getWebView().evaluateJavascript(js, null);
  }
}
