package cool.autoloop.console.update;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 应用内更新：原生层 <=1.5s 自有双源探活与互备下载 APK → 强制校验 SHA-256 → 调起系统安装界面（系统强制核验同证书签名）。
 * 不放宽 WebView CSP；所有候选 URL 均须通过 UpdateVerifier.isAllowedUrl（URI.getHost 精确匹配）与重定向主机白名单校验。
 */
@CapacitorPlugin(name = "AutoloopUpdate")
public class AutoloopUpdate extends Plugin {
  private static final int MAX_APK_BYTES = 300 * 1024 * 1024;
  private static final int MAX_SHA_BYTES = 1024;
  private static final int PROBE_TIMEOUT_MS = 1500;
  private static final int CONNECT_MS = 15000;
  private static final int READ_MS = 60000;
  private final ExecutorService worker = Executors.newSingleThreadExecutor();
  private boolean busy;

  private static final class BadUrlException extends IOException {
    BadUrlException(String message) {
      super(message);
    }
  }

  private static final class SourceCandidate {
    final String source;
    final String url;
    final String shaUrl;

    SourceCandidate(String source, String url, String shaUrl) {
      this.source = source;
      this.url = url;
      this.shaUrl = shaUrl;
    }
  }

  @PluginMethod
  public void downloadAndInstall(PluginCall call) {
    final String primaryUrl = call.getString("url");
    final String primaryShaUrl = call.getString("sha256Url");
    final String name = call.getString("name");
    if (!UpdateVerifier.isSafeApkName(name)) {
      call.reject("UPDATE_BAD_URL", "UPDATE_BAD_URL");
      return;
    }

    final List<SourceCandidate> candidates = parseCandidates(call, primaryUrl, primaryShaUrl);
    if (candidates == null || candidates.isEmpty()) {
      call.reject("UPDATE_BAD_URL", "UPDATE_BAD_URL");
      return;
    }

    if (!canInstall()) {
      openInstallPermissionSettings();
      call.reject("UPDATE_NEED_PERMISSION", "UPDATE_NEED_PERMISSION");
      return;
    }
    synchronized (this) {
      if (busy) { call.reject("UPDATE_DOWNLOAD_FAILED", "UPDATE_DOWNLOAD_FAILED"); return; }
      busy = true;
    }

    worker.execute(() -> {
      File target = new File(updateDir(), name);
      try {
        boolean anyShaParseFailure = false;
        for (int i = 0; i < candidates.size(); i++) {
          SourceCandidate candidate = candidates.get(i);
          boolean hasBackup = (i + 1) < candidates.size();
          int probeConnectMs = hasBackup ? PROBE_TIMEOUT_MS : CONNECT_MS;
          int probeReadMs = hasBackup ? PROBE_TIMEOUT_MS : READ_MS;
          try {
            byte[] shaBytes = readBytes(candidate.shaUrl, MAX_SHA_BYTES, probeConnectMs, probeReadMs);
            String expected = UpdateVerifier.parseSha256(new String(shaBytes, StandardCharsets.UTF_8));
            if (expected == null) {
              anyShaParseFailure = true;
              if (hasBackup) continue;
              call.reject("UPDATE_NO_SHA", "UPDATE_NO_SHA");
              return;
            }
            download(candidate.url, target, hasBackup ? PROBE_TIMEOUT_MS : CONNECT_MS, READ_MS);
            if (!UpdateVerifier.matches(target, expected)) {
              // SHA-256 校验不符一律阻断安装并立即删除文件，绝不尝试带坏包继续
              target.delete();
              call.reject("UPDATE_SHA_MISMATCH", "UPDATE_SHA_MISMATCH");
              return;
            }
            launchInstaller(target);
            call.resolve(new JSObject().put("started", true).put("source", candidate.source));
            return;
          } catch (BadUrlException badUrl) {
            target.delete();
            call.reject("UPDATE_BAD_URL", "UPDATE_BAD_URL");
            return;
          } catch (IOException e) {
            target.delete();
            if (!hasBackup) {
              if (anyShaParseFailure) call.reject("UPDATE_NO_SHA", "UPDATE_NO_SHA");
              else call.reject("UPDATE_DOWNLOAD_FAILED", "UPDATE_DOWNLOAD_FAILED");
              return;
            }
          }
        }
        call.reject("UPDATE_DOWNLOAD_FAILED", "UPDATE_DOWNLOAD_FAILED");
      } catch (RuntimeException e) {
        target.delete();
        call.reject("UPDATE_NO_INSTALLER", "UPDATE_NO_INSTALLER");
      } finally {
        synchronized (this) { busy = false; }
      }
    });
  }

  private static String inferSourceFromAllowedUrl(String allowedUrl) {
    try {
      String host = URI.create(allowedUrl).getHost();
      return "nomoto.socialmore.net".equalsIgnoreCase(host) ? "oss" : "github";
    } catch (IllegalArgumentException e) {
      return "github";
    }
  }

  private List<SourceCandidate> parseCandidates(PluginCall call, String primaryUrl, String primaryShaUrl) {
    List<SourceCandidate> list = new ArrayList<>();
    JSArray rawSources = call.getArray("sources");
    if (rawSources != null && rawSources.length() > 0) {
      for (int i = 0; i < rawSources.length(); i++) {
        try {
          JSONObject item = rawSources.getJSONObject(i);
          if (item == null) return null;
          String u = item.optString("url", "");
          String s = item.optString("sha256Url", "");
          if (!UpdateVerifier.isAllowedUrl(u) || !UpdateVerifier.isAllowedUrl(s)) return null;
          String rawSrc = item.optString("source", "");
          String src = ("oss".equals(rawSrc) || "github".equals(rawSrc)) ? rawSrc : inferSourceFromAllowedUrl(u);
          list.add(new SourceCandidate(src, u, s));
        } catch (JSONException e) {
          return null;
        }
      }
      return list;
    }
    if (!UpdateVerifier.isAllowedUrl(primaryUrl) || !UpdateVerifier.isAllowedUrl(primaryShaUrl)) {
      return null;
    }
    list.add(new SourceCandidate(inferSourceFromAllowedUrl(primaryUrl), primaryUrl, primaryShaUrl));
    return list;
  }

  private boolean canInstall() {
    return Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getContext().getPackageManager().canRequestPackageInstalls();
  }

  private void openInstallPermissionSettings() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
    Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    try { getContext().startActivity(intent); } catch (RuntimeException ignored) { /* 没有该设置页时由 JS 提示手动开启 */ }
  }

  /** 应用私有缓存目录（不需要存储权限，也不会出现在相册/下载里）。 */
  private File updateDir() {
    File dir = new File(getContext().getCacheDir(), "updates");
    //noinspection ResultOfMethodCallIgnored
    dir.mkdirs();
    File[] old = dir.listFiles();
    if (old != null) for (File file : old) file.delete();
    return dir;
  }

  private HttpURLConnection open(String address, int connectMs, int readMs) throws IOException {
    if (!UpdateVerifier.isAllowedUrl(address)) throw new BadUrlException("非白名单下载地址");
    URL currentUrl = new URL(address);
    for (int hop = 0; hop <= 5; hop++) {
      if (!UpdateVerifier.isAllowedRedirectUrl(currentUrl)) {
        throw new BadUrlException("非受信任 https 重定向主机");
      }
      HttpURLConnection connection = (HttpURLConnection) currentUrl.openConnection();
      connection.setConnectTimeout(connectMs);
      connection.setReadTimeout(readMs);
      connection.setInstanceFollowRedirects(false);
      connection.setRequestProperty("User-Agent", "nomoto-update");
      int code = connection.getResponseCode();
      if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
        String location = connection.getHeaderField("Location");
        connection.disconnect();
        if (location == null || location.isEmpty()) throw new IOException("重定向缺少 Location");
        currentUrl = new URL(currentUrl, location);
        continue;
      }
      if (code != 200) {
        connection.disconnect();
        throw new IOException("HTTP " + code);
      }
      if (!UpdateVerifier.isAllowedRedirectUrl(connection.getURL())) {
        connection.disconnect();
        throw new BadUrlException("非受信任 https 重定向主机");
      }
      return connection;
    }
    throw new IOException("重定向次数超限");
  }

  private byte[] readBytes(String address, int limit, int connectMs, int readMs) throws IOException {
    HttpURLConnection connection = open(address, connectMs, readMs);
    try (InputStream in = connection.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
      byte[] buffer = new byte[512];
      int read;
      while ((read = in.read(buffer)) > 0) {
        out.write(buffer, 0, read);
        if (out.size() > limit) throw new IOException("校验文件过大");
      }
      return out.toByteArray();
    } finally { connection.disconnect(); }
  }

  private void download(String address, File target, int connectMs, int readMs) throws IOException {
    HttpURLConnection connection = open(address, connectMs, readMs);
    try (InputStream in = connection.getInputStream(); OutputStream out = new FileOutputStream(target)) {
      byte[] buffer = new byte[64 * 1024];
      long total = 0;
      int read;
      while ((read = in.read(buffer)) > 0) {
        total += read;
        if (total > MAX_APK_BYTES) throw new IOException("安装包过大");
        out.write(buffer, 0, read);
      }
    } finally { connection.disconnect(); }
  }

  private void launchInstaller(File apk) {
    Context context = getContext();
    Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".updatefiles", apk);
    Intent intent = new Intent(Intent.ACTION_VIEW);
    intent.setDataAndType(uri, "application/vnd.android.package-archive");
    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
    context.startActivity(intent);
  }
}
