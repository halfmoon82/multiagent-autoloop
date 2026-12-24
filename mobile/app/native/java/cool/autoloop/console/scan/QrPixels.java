package cool.autoloop.console.scan;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.NotFoundException;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.multi.qrcode.QRCodeMultiReader;
import java.io.UnsupportedEncodingException;
import java.net.URLDecoder;
import java.util.EnumMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import java.net.URI;
import java.net.URISyntaxException;

/** ZXing owns QR detection/decoding; selection only rejects ambiguous binding codes. */
public final class QrPixels {
  private static final Pattern BIND = Pattern.compile("(?:autoloop://bind\\?token=)?[0-9a-f]{64}");
  private static final Pattern FRAGMENT = Pattern.compile("bind=[0-9a-f]{64}");
  private static final Pattern HEX64 = Pattern.compile("[0-9a-f]{64}");
  private static boolean isValidRoute(String raw) {
    try {
      URI uri = new URI(raw);
      String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
      String host = uri.getHost();
      boolean local = "localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
      boolean secure = "https".equals(scheme) || "wss".equals(scheme);
      boolean localPlain = local && ("http".equals(scheme) || "ws".equals(scheme));
      String path = uri.getRawPath();
      return (secure || localPlain) && host != null && uri.getRawUserInfo() == null &&
          uri.getPort() <= 65535 &&
          (path == null || path.isEmpty() || "/".equals(path)) &&
          uri.getRawQuery() == null && uri.getRawFragment() == null;
    } catch (URISyntaxException ignored) { return false; }
  }
  private static boolean isOfficialBinding(String value) {
    if (!value.startsWith("autoloop://bind?") || value.indexOf('#') >= 0) return false;
    try {
      URI uri = new URI(value);
      String query = uri.getRawQuery();
      if (query == null || !value.equals("autoloop://bind?" + query)) return false;
      String[] pairs = query.split("&", -1);
      if (pairs.length != 4) return false;
      int seen = 0;
      String route = null;
      String peer = null;
      String fp = null;
      String token = null;
      for (String pair : pairs) {
        int eq = pair.indexOf('=');
        if (eq <= 0) return false;
        String key = pair.substring(0, eq);
        String rawVal = pair.substring(eq + 1);
        int bit;
        switch (key) {
          case "route": bit = 1; break;
          case "peer": bit = 2; break;
          case "fp": bit = 4; break;
          case "token": bit = 8; break;
          default: return false;
        }
        if ((seen & bit) != 0) return false;
        seen |= bit;
        if ("token".equals(key)) {
          token = rawVal;
        } else {
          String decoded = URLDecoder.decode(rawVal, "UTF-8").trim();
          if ("route".equals(key)) route = decoded;
          else if ("peer".equals(key)) peer = decoded;
          else fp = decoded;
        }
      }
      return seen == 15 && token != null && HEX64.matcher(token).matches() &&
          peer != null && !peer.isEmpty() && fp != null && !fp.isEmpty() &&
          route != null && isValidRoute(route);
    } catch (URISyntaxException | UnsupportedEncodingException | IllegalArgumentException ignored) {
      return false;
    }
  }
  private static boolean isBinding(String text) {
    String value = text.trim();
    if (BIND.matcher(value).matches() || isOfficialBinding(value)) return true;
    try {
      URI uri = new URI(value);
      String host = uri.getHost();
      boolean local = "localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
      return ("https".equals(uri.getScheme()) || (local && "http".equals(uri.getScheme()))) &&
          host != null && uri.getRawUserInfo() == null && uri.getPort() <= 65535 &&
          "/mobile/".equals(uri.getRawPath()) && uri.getRawQuery() == null &&
          uri.getRawFragment() != null && FRAGMENT.matcher(uri.getRawFragment()).matches();
    } catch (URISyntaxException ignored) { return false; }
  }
  public static final class ScanFailure extends Exception {
    public final String code;
    public ScanFailure(String code) { super(code); this.code = code; }
  }
  public static String decode(int[] pixels, int width, int height) throws ScanFailure {
    RGBLuminanceSource source = new RGBLuminanceSource(width, height, pixels);
    Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
    hints.put(DecodeHintType.TRY_HARDER, Boolean.TRUE);
    for (int inverted = 0; inverted < 2; inverted++) {
      try {
        Result[] results = new QRCodeMultiReader().decodeMultiple(
            new BinaryBitmap(new HybridBinarizer(inverted == 0 ? source : source.invert())), hints);
        String selected = null;
        for (Result result : results) {
          if (!isBinding(result.getText())) continue;
          if (selected != null) throw new ScanFailure("AMBIGUOUS");
          selected = result.getText();
        }
        if (selected != null) return selected;
        throw new ScanFailure("INVALID_BIND");
      } catch (NotFoundException ignored) { /* Retry inverse luminance, never log image content. */ }
    }
    throw new ScanFailure("NO_QR");
  }
  private QrPixels() {}
}
