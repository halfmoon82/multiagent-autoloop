package cool.autoloop.console.update;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** 更新包的纯逻辑：URL 与文件名校验、.sha256 解析、文件摘要。不依赖 Android，可在 JVM 单测。 */
public final class UpdateVerifier {
  private static final Pattern HEX64 = Pattern.compile("^[0-9a-fA-F]{64}");
  private static final Pattern APK_NAME = Pattern.compile("^nomoto-[A-Za-z0-9._-]{1,80}\\.apk$");

  private UpdateVerifier() {}

  /** 只允许 https 的 GitHub 下载地址（release 附件重定向到 githubusercontent，由 HttpURLConnection 跟随，起点必须是 github.com）。 */
  public static boolean isAllowedUrl(String url) {
    return url != null && url.startsWith("https://github.com/") && !url.contains("..") && url.length() < 600;
  }

  /** 文件名只取校验过的 nomoto-*.apk，杜绝路径穿越。 */
  public static boolean isSafeApkName(String name) {
    return name != null && APK_NAME.matcher(name).matches();
  }

  /** 解析 `sha256sum` 格式（“<64 位十六进制>  文件名”）或纯摘要，返回小写十六进制；不合法返回 null。 */
  public static String parseSha256(String text) {
    if (text == null) return null;
    Matcher matcher = HEX64.matcher(text.trim());
    return matcher.find() ? matcher.group().toLowerCase(Locale.ROOT) : null;
  }

  public static String sha256Hex(File file) throws IOException {
    try (InputStream in = new FileInputStream(file)) {
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      byte[] buffer = new byte[64 * 1024];
      int read;
      while ((read = in.read(buffer)) > 0) digest.update(buffer, 0, read);
      StringBuilder out = new StringBuilder();
      for (byte b : digest.digest()) out.append(String.format(Locale.ROOT, "%02x", b));
      return out.toString();
    } catch (java.security.NoSuchAlgorithmException e) {
      throw new IOException(e);
    }
  }

  public static boolean matches(File file, String expectedHex) throws IOException {
    return expectedHex != null && sha256Hex(file).equals(expectedHex.toLowerCase(Locale.ROOT));
  }
}
