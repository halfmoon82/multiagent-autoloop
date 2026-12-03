package cool.autoloop.console.update;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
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
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 应用内更新：下载 APK → 校验 sha256 → 调起系统安装界面。
 * 只在用户点「下载并安装」时被调用；最后一步永远是系统安装界面上用户自己点「安装」。
 * 不上传任何数据；下载地址只接受 https://github.com/；校验失败删除文件。
 * 覆盖安装能否保留数据取决于新包与当前包同一签名，系统安装器会自行拒绝签名不一致的包。
 */
@CapacitorPlugin(name = "AutoloopUpdate")
public class AutoloopUpdate extends Plugin {
  private static final int MAX_APK_BYTES = 300 * 1024 * 1024;
  private static final int MAX_SHA_BYTES = 1024;
  private static final int CONNECT_MS = 15000;
  private static final int READ_MS = 60000;
  private final ExecutorService worker = Executors.newSingleThreadExecutor();
  private boolean busy;

  @PluginMethod
  public void downloadAndInstall(PluginCall call) {
    final String url = call.getString("url");
    final String shaUrl = call.getString("sha256Url");
    final String name = call.getString("name");
    if (!UpdateVerifier.isAllowedUrl(url) || !UpdateVerifier.isAllowedUrl(shaUrl) || !UpdateVerifier.isSafeApkName(name)) {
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
        String expected = UpdateVerifier.parseSha256(new String(readBytes(shaUrl, MAX_SHA_BYTES), "UTF-8"));
        if (expected == null) { call.reject("UPDATE_NO_SHA", "UPDATE_NO_SHA"); return; }
        download(url, target);
        if (!UpdateVerifier.matches(target, expected)) {
          target.delete();
          call.reject("UPDATE_SHA_MISMATCH", "UPDATE_SHA_MISMATCH");
          return;
        }
        launchInstaller(target);
        call.resolve(new JSObject().put("started", true));
      } catch (IOException e) {
        target.delete();
        call.reject("UPDATE_DOWNLOAD_FAILED", "UPDATE_DOWNLOAD_FAILED");
      } catch (RuntimeException e) {
        target.delete();
        call.reject("UPDATE_NO_INSTALLER", "UPDATE_NO_INSTALLER");
      } finally {
        synchronized (this) { busy = false; }
      }
    });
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
    if (old != null) for (File file : old) file.delete(); // 只留本次下载，旧包不堆积
    return dir;
  }

  private HttpURLConnection open(String address) throws IOException {
    HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
    connection.setConnectTimeout(CONNECT_MS);
    connection.setReadTimeout(READ_MS);
    connection.setInstanceFollowRedirects(true); // github.com → release-assets.githubusercontent.com，同为 https
    connection.setRequestProperty("User-Agent", "nomoto-update");
    if (connection.getResponseCode() != 200) { connection.disconnect(); throw new IOException("HTTP " + connection.getResponseCode()); }
    if (!"https".equals(connection.getURL().getProtocol())) { connection.disconnect(); throw new IOException("非 https 重定向"); }
    return connection;
  }

  private byte[] readBytes(String address, int limit) throws IOException {
    HttpURLConnection connection = open(address);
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

  private void download(String address, File target) throws IOException {
    HttpURLConnection connection = open(address);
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
