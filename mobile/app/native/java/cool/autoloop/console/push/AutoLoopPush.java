package cool.autoloop.console.push;

import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;

import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import cool.autoloop.console.auth.AutoLoopBridge;

/**
 * 华为 Push Kit 原生桥（#906 起仅经 AutoLoopBridge 顶层限定 WebMessageListener 通道承载 window.AutoloopPush，
 * 不再向所有子帧暴露 JavascriptInterface）：向 H5 回拨 autoloop:push-token / autoloop:push-status，
 * 点击推送回拨 autoloop:notify-open（带 consoleOrigin）。凭据（agconnect-services.json）构建期注入、不入库；
 * 缺省时报 NO_CREDENTIALS，H5 如实标注并回落轮询通知。
 */
@CapacitorPlugin(name = "AutoloopPush")
public class AutoLoopPush extends Plugin {
  static final String TAG = "AutoloopPush";
  static final String REASON_NO_CREDENTIALS = "NO_CREDENTIALS";
  static final String REASON_INIT_FAILED = "INIT_FAILED";

  private static volatile AutoLoopPush instance;
  // 冷启动点击路由：WebView 就绪前的回拨会丢，暂存给 H5 经 takeLaunchRoute 取走（只取一次）。
  private static volatile String pendingLaunchRoute = "";
  private static volatile String lastToken = "";
  private volatile AutoloopPushBridge pushBridge;
  private final Handler main = new Handler(Looper.getMainLooper());

  @Override
  public void load() {
    super.load();
    instance = this;
    pushBridge = new AutoloopPushBridge(this);
    captureLaunchRoute(getActivity() != null ? getActivity().getIntent() : null);
    AutoLoopBridge.installTopLevelChannel(getBridge());
  }

  @Override
  protected void handleOnNewIntent(Intent intent) {
    super.handleOnNewIntent(intent);
    captureLaunchRoute(intent);
    String route = pendingLaunchRoute;
    if (route != null && !route.isEmpty()) {
      AutoLoopBridge.syncPushLaunchRoute(route);
      emit("autoloop:notify-open", route);
    }
  }

  /** 推送点击 Intent 的 extras 来自 data 载荷（consoleOrigin / route 等），读后移除，避免 Activity 重建时重复跳转。 */
  private void captureLaunchRoute(Intent intent) {
    if (intent == null) return;
    String origin = intent.getStringExtra("consoleOrigin");
    String data = intent.getStringExtra("data");
    JSONObject payload = null;
    try {
      if (data != null && !data.isEmpty()) payload = new JSONObject(data);
      else if (origin != null && !origin.isEmpty()) {
        payload = new JSONObject();
        payload.put("consoleOrigin", origin);
        String consoleId = intent.getStringExtra("consoleId");
        if (consoleId != null && !consoleId.isEmpty()) payload.put("consoleId", consoleId);
        String route = intent.getStringExtra("route");
        if (route != null && !route.isEmpty()) payload.put("route", new JSONObject(route));
      }
    } catch (Exception ignored) { return; }
    if (payload == null || payload.optString("consoleOrigin", "").isEmpty()) return;
    intent.removeExtra("consoleOrigin");
    intent.removeExtra("consoleId");
    intent.removeExtra("data");
    intent.removeExtra("route");
    pendingLaunchRoute = payload.toString();
  }

  /** 只读读取暂存的点击路由（供顶层注入缓存快照，不消费）。 */
  public static String peekLaunchRoute() {
    String route = pendingLaunchRoute;
    return route == null ? "" : route;
  }

  /** H5 取走暂存的点击路由（只取一次），无则返回空串。 */
  public static String takeLaunchRoute() {
    String route = pendingLaunchRoute;
    pendingLaunchRoute = "";
    return route == null ? "" : route;
  }

  public static String currentToken() {
    return lastToken == null ? "" : lastToken;
  }

  /** 仅由 AutoLoopBridge 顶层限定 WebMessageListener（已校验 isMainFrame 与顶层 HTTPS origin）分发调用。 */
  public static void handleBridgeMessage(String method) {
    if ("takeLaunchRoute".equals(method)) {
      takeLaunchRoute();
      return;
    }
    AutoLoopPush plugin = instance;
    AutoloopPushBridge bridge = plugin != null ? plugin.pushBridge : null;
    if (bridge == null) return;
    if ("start".equals(method)) {
      bridge.start();
    }
  }

  /** start()：向 HMS 申请 token；缺凭据/初始化失败只回报状态，不抛错、不阻塞启动。 */
  void startPush() {
    final Context context = getContext();
    new Thread(() -> {
      String token = HmsTokenFetcher.fetch(context);
      if (token == null) {
        emitStatus(false, HmsTokenFetcher.hasCredentials(context) ? REASON_INIT_FAILED : REASON_NO_CREDENTIALS);
      } else {
        onToken(token);
      }
    }, "autoloop-push-token").start();
  }

  /** 新 token（首次获取或 HMS 刷新）：记下并回拨 H5，由 H5 上传全部已绑定控制台。 */
  static void onToken(String token) {
    if (token == null || token.isEmpty()) return;
    lastToken = token;
    AutoLoopBridge.syncPushToken(token);
    AutoLoopPush plugin = instance;
    if (plugin == null) return;
    try {
      JSONObject detail = new JSONObject();
      detail.put("token", token);
      plugin.emit("autoloop:push-token", detail.toString());
    } catch (Exception ignored) { /* 回拨失败时 H5 启动后经 currentToken 补取 */ }
  }

  static void emitStatus(boolean available, String reason) {
    AutoLoopPush plugin = instance;
    if (plugin == null) return;
    try {
      JSONObject detail = new JSONObject();
      detail.put("available", available);
      detail.put("reason", reason == null ? "" : reason);
      plugin.emit("autoloop:push-status", detail.toString());
    } catch (Exception ignored) { /* 状态回拨失败不影响 App */ }
  }

  private void emit(String event, String detailJson) {
    final WebView webView = getBridge().getWebView();
    final String js = "window.dispatchEvent(new CustomEvent('" + event + "',{detail:" + detailJson + "}));";
    main.post(() -> webView.evaluateJavascript(js, null));
  }
}
