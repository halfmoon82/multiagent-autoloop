package cool.autoloop.console.update;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** 更新包的纯逻辑：URI.getHost 精确主机白名单与文件名校验、.sha256 解析、文件摘要。不依赖 Android，可在 JVM 单测。 */
public final class UpdateVerifier {
  private static final Pattern HEX64 = Pattern.compile("^[0-9a-fA-F]{64}");
  private static final Pattern APK_NAME = Pattern.compile("^nomoto-[A-Za-z0-9._-]{1,80}\\.apk$");
  private static final Set<String> ALLOWED_HOSTS = Collections.unmodifiableSet(
      new HashSet<>(Arrays.asList("nomoto.socialmore.net", "github.com")));
  private static final Set<String> ALLOWED_REDIRECT_HOSTS = Collections.unmodifiableSet(
      new HashSet<>(Arrays.asList(
          "nomoto.socialmore.net",
          "github.com",
          "objects.githubusercontent.com",
          "release-assets.githubusercontent.com")));

  private UpdateVerifier() {}

  /** 使用 URI.getHost() 精确校验 HTTPS 主机名（仅允许 nomoto.socialmore.net 与 github.com，严禁前缀/后缀伪造域名、凭据与路径穿越）。 */
  public static boolean isAllowedUrl(String url) {
    if (url == null || url.isEmpty() || url.length() >= 600 || url.contains("..") || url.contains("\\")) {
      return false;
    }
    try {
      URI uri = new URI(url);
      if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
      if (uri.getRawUserInfo() != null || uri.getPort() != -1) return false;
      String host = uri.getHost();
      if (host == null || !ALLOWED_HOSTS.contains(host.toLowerCase(Locale.ROOT))) return false;
      String rawPath = uri.getRawPath();
      String decodedPath = uri.getPath();
      return rawPath != null
          && rawPath.startsWith("/")
          && !rawPath.contains("//")
          && decodedPath != null
          && !decodedPath.contains("..")
          && !decodedPath.contains("\\");
    } catch (URISyntaxException e) {
      return false;
    }
  }

  /** 重定向落地地址精确主机白名单（URI.getHost 精确匹配，仅允许自有 OSS、github.com 及 GitHub 官方 Release 资产域名）。 */
  public static boolean isAllowedRedirectUrl(URL target) {
    if (target == null) return false;
    String raw = target.toString();
    if (raw.isEmpty() || raw.length() >= 4096 || raw.contains("\\")) return false;
    try {
      URI uri = target.toURI();
      if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
      if (uri.getRawUserInfo() != null) return false;
      int port = uri.getPort();
      if (port != -1 && port != 443) return false;
      String host = uri.getHost();
      String rawPath = uri.getRawPath();
      String decodedPath = uri.getPath();
      return host != null
          && ALLOWED_REDIRECT_HOSTS.contains(host.toLowerCase(Locale.ROOT))
          && rawPath != null
          && rawPath.startsWith("/")
          && !rawPath.contains("//")
          && !rawPath.contains("..")
          && decodedPath != null
          && !decodedPath.contains("..")
          && !decodedPath.contains("\\");
    } catch (URISyntaxException e) {
      return false;
    }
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
