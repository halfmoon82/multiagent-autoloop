package cool.autoloop.console.push;

import android.webkit.JavascriptInterface;

/** 顶层限定通道（AutoLoopBridge WebMessageListener）分发的 AutoloopPush 原生动作实现，不再直接注入 WebView 子帧。 */
final class AutoloopPushBridge {
  private final AutoLoopPush plugin;

  AutoloopPushBridge(AutoLoopPush plugin) {
    this.plugin = plugin;
  }

  @JavascriptInterface
  public void start() {
    plugin.startPush();
  }

  @JavascriptInterface
  public String takeLaunchRoute() {
    return AutoLoopPush.takeLaunchRoute();
  }

  @JavascriptInterface
  public String currentToken() {
    return AutoLoopPush.currentToken();
  }
}
