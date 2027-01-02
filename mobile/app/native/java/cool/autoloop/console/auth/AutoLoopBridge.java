package cool.autoloop.console.auth;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebView;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.Bridge;
import com.getcapacitor.Plugin;

import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;

import cool.autoloop.console.notify.AutoLoopNotifications;
import cool.autoloop.console.push.AutoLoopPush;

/**
 * 原生桥适配层。Capacitor 把插件方法暴露在 window.Capacitor.Plugins.<插件名>.<方法名>，
 * 但 H5 shell.mjs 用的是 window.Autoloop* 全局，且期望原始 token 字符串、原始布尔值与
 * start(url,name) 两参调用。这里在 WebView 顶层帧同步注入 H5 契约全局对象，并通过
 * WebViewCompat.addWebMessageListener（严格限定顶层 HTTPS origin + isMainFrame）承载推送与通知桥，
 * 避免向 opaque origin 沙箱插件 iframe 暴露原生能力。
 */
public final class AutoLoopBridge {
  static final String TOP_BRIDGE_NAME = "AutoloopTopBridge";
  static final String SECURE_STORAGE_SHIM =
      "window.AutoloopSecureStorage={"
          + "get:function(){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopSecureStorage;"
          + "if(!p)return Promise.resolve(null);"
          + "return p.nativeGet().then(function(r){"
          + "if(r&&r.error){window.AutoloopSecureStorageError={code:r.error,message:'安全存储不可用，请重启 App 后重新绑定'};"
          + "window.dispatchEvent(new CustomEvent('autoloop:secure-storage-error',{detail:window.AutoloopSecureStorageError}));}"
          + "return (r&&typeof r.value==='string')?r.value:null;"
          + "}).catch(function(){return null;});},"
          + "set:function(token){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopSecureStorage;"
          + "return p?p.nativeSet({value:String(token)}):Promise.resolve();},"
          + "remove:function(){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopSecureStorage;"
          + "return p?p.nativeRemove():Promise.resolve();}"
          + "};";

  static final String BIOMETRIC_SHIM =
      "window.AutoloopBiometric={"
          + "isUnprotected:function(){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopBiometric;"
          + "if(!p)return Promise.resolve(false);"
          + "return p.nativeIsUnprotected().then(function(r){return !!(r&&r.ok);}).catch(function(){return false;});},"
          + "verify:function(){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopBiometric;"
          + "if(!p)return Promise.resolve(false);"
          + "return p.nativeVerify().then(function(r){return !!(r&&r.ok);})"
          + ".catch(function(){return false;});},"
          + "getStartupLock:function(){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopBiometric;"
          + "if(!p||!p.nativeGetStartupLock)return Promise.resolve({enabled:false,promptedVersion:'',version:'',hasCredential:false});"
          + "return p.nativeGetStartupLock().then(function(r){return {enabled:!!(r&&r.enabled),promptedVersion:(r&&r.promptedVersion)||'',version:String((r&&r.version)||''),hasCredential:!!(r&&r.hasCredential)};})"
          + ".catch(function(){return {enabled:false,promptedVersion:'',version:'',hasCredential:false};});},"
          + "setStartupLock:function(enabled,promptedVersion){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopBiometric;"
          + "if(!p||!p.nativeSetStartupLock)return Promise.resolve({ok:false,message:'启动锁原生桥不可用'});"
          + "return p.nativeSetStartupLock({enabled:!!enabled,promptedVersion:String(promptedVersion||'')}).then(function(r){return {ok:!!(r&&r.ok),enabled:!!(r&&r.enabled),promptedVersion:(r&&r.promptedVersion)||''};})"
          + ".catch(function(e){return {ok:false,message:String((e&&e.message)||'启动锁设置失败')};});}"
          + "};";

  static final String DOWNLOAD_SHIM =
      "window.AutoloopDownload={"
          + "start:function(url,name){"
          + "var p=window.Capacitor&&window.Capacitor.Plugins&&window.Capacitor.Plugins.AutoloopDownload;"
          + "if(!p)return Promise.resolve({started:false,reason:'NO_BRIDGE'});"
          + "return p.nativeStart({url:String(url),name:String(name||'下载')})"
          + ".then(function(r){return {started:!!(r&&r.started),id:r&&r.id};})"
          + ".catch(function(e){return {started:false,reason:String((e&&e.message)||'')+' '+String((e&&e.code)||'')};});}"
          + "};";

  static final String QR_SCAN_SHIM =
      "window.AutoloopQrScan={"
          + "startCamera:function(){return window.Capacitor.nativePromise('AutoloopQrScan','startCamera',{});},"
          + "pickImage:function(){return window.Capacitor.nativePromise('AutoloopQrScan','pickImage',{});}};";

  private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
  private static WeakReference<WebView> webViewRef = new WeakReference<>(null);
  private static WeakReference<WebView> channelWebViewRef = new WeakReference<>(null);
  private static Set<String> channelAllowedOrigins = Collections.emptySet();
  private static ScriptHandler topDocumentScriptHandler = null;
  private static String lastDocumentStartScript = null;
  private static volatile boolean channelIsolated = false;
  private static volatile String channelUnsupportedReason = "WEB_MESSAGE_LISTENER_UNSUPPORTED";

  private AutoLoopBridge() {}

  /** 规范化顶层 HTTPS origin 规则（scheme://host[:port]）；拒绝非 https、含 userInfo 与任何含 * 的通配主机。 */
  static String normalizeHttpsOriginRule(String rawUrl) {
    if (rawUrl == null || rawUrl.isEmpty()) return null;
    Uri uri = Uri.parse(rawUrl.trim());
    String scheme = uri.getScheme();
    String host = uri.getHost();
    String userInfo = uri.getUserInfo();
    if (!"https".equalsIgnoreCase(scheme)
        || (userInfo != null && !userInfo.isEmpty())
        || host == null || host.isEmpty() || host.contains("*")) {
      return null;
    }
    int port = uri.getPort();
    String normalizedHost = host.toLowerCase(Locale.ROOT);
    return (port > 0 && port != 443)
        ? ("https://" + normalizedHost + ":" + port)
        : ("https://" + normalizedHost);
  }

  static Set<String> resolveAllowedOrigins(Bridge bridge) {
    Set<String> rules = new LinkedHashSet<>();
    rules.add("https://localhost");
    if (bridge != null) {
      String localRule = normalizeHttpsOriginRule(bridge.getLocalUrl());
      if (localRule != null) rules.add(localRule);
      String serverRule = normalizeHttpsOriginRule(bridge.getServerUrl());
      if (serverRule != null) rules.add(serverRule);
    }
    return Collections.unmodifiableSet(rules);
  }

  /** 在 WebView 上安装仅向宿主顶层 HTTPS origin 开放的消息通道与文档首脚本；不支持时不注册全局桥并标记 isolated:false。 */
  public static void installTopLevelChannel(Bridge bridge) {
    if (bridge == null) return;
    WebView webView = bridge.getWebView();
    if (webView == null) return;
    if (Looper.myLooper() != Looper.getMainLooper()) {
      MAIN_HANDLER.post(() -> installTopLevelChannelOnMain(bridge, webView));
      return;
    }
    installTopLevelChannelOnMain(bridge, webView);
  }

  private static void installTopLevelChannelOnMain(Bridge bridge, WebView webView) {
    webViewRef = new WeakReference<>(webView);
    if (channelWebViewRef.get() == webView) {
      injectTopLevelIsolationShim(webView);
      return;
    }
    clearDocumentStartScriptOnMain();
    final Set<String> allowedOrigins = resolveAllowedOrigins(bridge);
    channelAllowedOrigins = allowedOrigins;
    boolean hasMessageListener = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER);
    boolean hasDocStartScript = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT);
    boolean isolated = false;
    String reason = !hasMessageListener
        ? "WEB_MESSAGE_LISTENER_UNSUPPORTED"
        : (!hasDocStartScript ? "DOCUMENT_START_SCRIPT_UNSUPPORTED" : "CHANNEL_INSTALL_FAILED");
    if (!allowedOrigins.isEmpty() && hasMessageListener && hasDocStartScript) {
      try {
        WebViewCompat.addWebMessageListener(
            webView,
            TOP_BRIDGE_NAME,
            allowedOrigins,
            (WebView view, WebMessageCompat message, Uri sourceOrigin, boolean isMainFrame, JavaScriptReplyProxy replyProxy) -> {
              if (!isMainFrame) return;
              String originRule = sourceOrigin == null
                  ? null
                  : normalizeHttpsOriginRule(sourceOrigin.toString());
              if (originRule == null || !allowedOrigins.contains(originRule)) return;
              String data = message != null ? message.getData() : null;
              if (data == null || data.isEmpty()) return;
              handleTopBridgeMessage(data, replyProxy);
            });
        isolated = true;
        reason = "";
      } catch (Exception ignored) {
        isolated = false;
      }
    }
    channelIsolated = isolated;
    channelUnsupportedReason = reason;
    channelWebViewRef = new WeakReference<>(webView);
    injectTopLevelIsolationShim(webView);
  }

  private static void handleTopBridgeMessage(String data, JavaScriptReplyProxy replyProxy) {
    try {
      JSONObject json = new JSONObject(data);
      String target = json.optString("target", "");
      String method = json.optString("method", "");
      String id = json.optString("id", "");
      if ("push".equals(target)) {
        AutoLoopPush.handleBridgeMessage(method);
      } else if ("notify".equals(target)) {
        AutoLoopNotifications.handleBridgeMessage(method, json);
      } else {
        return;
      }
      if ("takeLaunchRoute".equals(method)) {
        refreshDocumentStartSnapshot();
      }
      if (!id.isEmpty() && replyProxy != null) {
        JSONObject ack = new JSONObject();
        ack.put("id", id);
        ack.put("ok", true);
        replyProxy.postMessage(ack.toString());
      }
    } catch (Exception ignored) { /* 非法消息静默丢弃，不影响宿主 */ }
  }

  private static void clearDocumentStartScriptOnMain() {
    if (topDocumentScriptHandler != null) {
      try {
        topDocumentScriptHandler.remove();
      } catch (Exception ignored) { /* WebView 已销毁时忽略 */ }
      topDocumentScriptHandler = null;
    }
    lastDocumentStartScript = null;
  }

  private static boolean refreshDocumentStartScriptOnMain(WebView webView, String js) {
    if (webView == null
        || channelAllowedOrigins.isEmpty()
        || !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
      return false;
    }
    if (topDocumentScriptHandler != null && js.equals(lastDocumentStartScript)) {
      return true;
    }
    clearDocumentStartScriptOnMain();
    try {
      topDocumentScriptHandler = WebViewCompat.addDocumentStartJavaScript(
          webView, js, channelAllowedOrigins);
      if (topDocumentScriptHandler != null) {
        lastDocumentStartScript = js;
        return true;
      }
    } catch (Exception ignored) {
      topDocumentScriptHandler = null;
    }
    return false;
  }

  private static void refreshDocumentStartSnapshot() {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      MAIN_HANDLER.post(AutoLoopBridge::refreshDocumentStartSnapshot);
      return;
    }
    WebView webView = channelWebViewRef.get();
    if (webView == null) return;
    refreshDocumentStartScriptOnMain(webView, buildTopLevelIsolationShim());
  }

  static String buildTopLevelIsolationShim() {
    if (!channelIsolated) {
      String reason = JSONObject.quote(
          channelUnsupportedReason == null || channelUnsupportedReason.isEmpty()
              ? "WEB_MESSAGE_LISTENER_UNSUPPORTED"
              : channelUnsupportedReason);
      return "if(window===window.top)window.__autoloopBridgeIsolation={isolated:false,reason:" + reason + "};";
    }
    String pushRoute = JSONObject.quote(AutoLoopPush.peekLaunchRoute());
    String pushToken = JSONObject.quote(AutoLoopPush.currentToken());
    String notifyRoute = JSONObject.quote(AutoLoopNotifications.peekLaunchRoute());
    return "(function(){"
        + "if(window!==window.top)return;"
        + "var ch=window." + TOP_BRIDGE_NAME + ";"
        + "if(!ch||typeof ch.postMessage!=='function'){"
        + "window.__autoloopBridgeIsolation={isolated:false,reason:'ORIGIN_NOT_ALLOWED'};"
        + "return;}"
        + "window.__autoloopBridgeIsolation={isolated:true,channel:'WebMessageListener'};"
        + "var st=window.__autoloopTopState=window.__autoloopTopState||"
        + "{installed:false,pushRoute:'',lastTakenPushRoute:'',pushToken:'',notifyRoute:'',lastTakenNotifyRoute:''};"
        + "var pr=" + pushRoute + ",pt=" + pushToken + ",nr=" + notifyRoute + ";"
        + "if(pr&&pr!==st.lastTakenPushRoute)st.pushRoute=pr;"
        + "if(pt)st.pushToken=pt;"
        + "if(nr&&nr!==st.lastTakenNotifyRoute)st.notifyRoute=nr;"
        + "if(st.installed&&window.AutoloopPush&&window.AutoloopNotify)return;"
        + "st.installed=true;"
        + "var post=function(p){ch.postMessage(JSON.stringify(p));};"
        + "window.AutoloopPush={"
        + "start:function(){post({target:'push',method:'start'});},"
        + "takeLaunchRoute:function(){var r=st.pushRoute||'';if(r){st.lastTakenPushRoute=r;st.pushRoute='';}post({target:'push',method:'takeLaunchRoute'});return r;},"
        + "currentToken:function(){return st.pushToken||'';}"
        + "};"
        + "window.AutoloopNotify={"
        + "setReplyContext:function(o){post({target:'notify',method:'setReplyContext',arg:String(o==null?'':o)});},"
        + "notify:function(d){post({target:'notify',method:'notify',arg:String(d==null?'':d)});},"
        + "cancel:function(id){if(id!=null)post({target:'notify',method:'cancel',arg:String(id)});},"
        + "clearNotifications:function(o){post({target:'notify',method:'clearNotifications',arg:String(o==null?'':o)});},"
        + "pruneNotifications:function(o){post({target:'notify',method:'pruneNotifications',arg:String(o==null?'':o)});},"
        + "onReply:function(cb){if(cb!=null)post({target:'notify',method:'onReply',arg:String(cb)});},"
        + "setActiveSession:function(id){post({target:'notify',method:'setActiveSession',arg:String(id==null?'':id)});},"
        + "takeLaunchRoute:function(){var r=st.notifyRoute||'';if(r){st.lastTakenNotifyRoute=r;st.notifyRoute='';}post({target:'notify',method:'takeLaunchRoute'});return r;},"
        + "setBadge:function(c){var n=Number(c);post({target:'notify',method:'setBadge',count:isFinite(n)&&n>=0?Math.floor(n):0});}"
        + "};"
        + "})();";
  }

  private static void injectTopLevelIsolationShim(WebView webView) {
    if (webView == null) return;
    if (Looper.myLooper() != Looper.getMainLooper()) {
      MAIN_HANDLER.post(() -> injectTopLevelIsolationShim(webView));
      return;
    }
    String js = buildTopLevelIsolationShim();
    if (channelWebViewRef.get() == webView) {
      if (!refreshDocumentStartScriptOnMain(webView, js) && channelIsolated) {
        channelIsolated = false;
        channelUnsupportedReason = "DOCUMENT_START_SCRIPT_FAILED";
        js = buildTopLevelIsolationShim();
        refreshDocumentStartScriptOnMain(webView, js);
      }
    }
    webView.evaluateJavascript(js, null);
  }

  public static void syncPushToken(String token) {
    refreshDocumentStartSnapshot();
    evalOnMain("if(window.__autoloopTopState)window.__autoloopTopState.pushToken="
        + JSONObject.quote(token == null ? "" : token) + ";");
  }

  public static void syncPushLaunchRoute(String route) {
    refreshDocumentStartSnapshot();
    evalOnMain("if(window.__autoloopTopState){window.__autoloopTopState.lastTakenPushRoute='';"
        + "window.__autoloopTopState.pushRoute=" + JSONObject.quote(route == null ? "" : route) + ";}");
  }

  public static void syncNotifyLaunchRoute(String route) {
    refreshDocumentStartSnapshot();
    evalOnMain("if(window.__autoloopTopState){window.__autoloopTopState.lastTakenNotifyRoute='';"
        + "window.__autoloopTopState.notifyRoute=" + JSONObject.quote(route == null ? "" : route) + ";}");
  }

  private static void evalOnMain(String js) {
    WebView webView = webView();
    if (webView == null) return;
    if (Looper.myLooper() == Looper.getMainLooper()) {
      webView.evaluateJavascript(js, null);
    } else {
      MAIN_HANDLER.post(() -> webView.evaluateJavascript(js, null));
    }
  }

  /** 插件 load 时注入 shim，并记下 WebView 供 WebChromeClient 使用。 */
  static void inject(Plugin plugin, String shim) {
    Bridge bridge = plugin.getBridge();
    if (bridge == null) return;
    WebView webView = bridge.getWebView();
    if (webView == null) return;
    webViewRef = new WeakReference<>(webView);
    webView.evaluateJavascript(shim, null);
  }

  /**
   * 每次页面开始/结束加载都重新注入全部 H5 契约全局对象。App 实际加载的是远程 /mobile/ 页面，
   * 插件 load 时注入的对象会随页面跳转丢失，导致生物识别/安全存储/下载桥在页面里不存在。
   * 注入是幂等的整体赋值，重复执行无副作用。
   */
  public static void injectAll(WebView webView) {
    if (webView == null) return;
    webViewRef = new WeakReference<>(webView);
    webView.evaluateJavascript(SECURE_STORAGE_SHIM, null);
    webView.evaluateJavascript(BIOMETRIC_SHIM, null);
    webView.evaluateJavascript(DOWNLOAD_SHIM, null);
    webView.evaluateJavascript(QR_SCAN_SHIM, null);
    injectTopLevelIsolationShim(webView);
  }

  static WebView webView() {
    return webViewRef.get();
  }

  /** 把原生侧的错误码与说明回传 JS，供页面显示明确提示（不输出令牌与堆栈）。 */
  static void reportToJs(String event, String code, String message) {
    WebView webView = webView();
    if (webView == null) return;
    String js = "window.AutoloopNativeError={code:'" + code + "',message:'" + message + "'};"
        + "window.dispatchEvent(new CustomEvent('" + event + "',{detail:window.AutoloopNativeError}));";
    webView.evaluateJavascript(js, null);
  }
}
