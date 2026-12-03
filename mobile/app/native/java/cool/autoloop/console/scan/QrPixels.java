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

/** ZXing owns QR detection/decoding; selection only rejects ambiguous binding codes. */
public final class QrPixels {
  private static final Pattern BIND = Pattern.compile("(?:autoloop://bind\\?token=)?[0-9a-f]{64}");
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
          if (!BIND.matcher(result.getText().trim()).matches()) continue;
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
