package cool.autoloop.console.scan;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.NotFoundException;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.multi.qrcode.QRCodeMultiReader;
import java.util.EnumMap;
import java.util.Map;
import java.util.regex.Pattern;
import java.net.URI;
import java.net.URISyntaxException;

/** ZXing owns QR detection/decoding; selection only rejects ambiguous binding codes. */
public final class QrPixels {
  private static final Pattern BIND = Pattern.compile("(?:autoloop://bind\\?token=)?[0-9a-f]{64}");
  private static final Pattern OFFICIAL_BIND = Pattern.compile("autoloop://bind\\?route=[^&#\\s]+&peer=[^&#\\s]+&fp=[^&#\\s]+&token=[0-9a-f]{64}");
  private static final Pattern FRAGMENT = Pattern.compile("bind=[0-9a-f]{64}");
  private static boolean isBinding(String text) {
    String value = text.trim();
    if (BIND.matcher(value).matches() || OFFICIAL_BIND.matcher(value).matches()) return true;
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
