package cool.autoloop.console.push;

import android.webkit.JavascriptInterface;

/** window.AutoloopPush 的原生实现：start 申请 token，takeLaunchRoute 取冷启动点击路由，currentToken 补取早到的 token。 */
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
