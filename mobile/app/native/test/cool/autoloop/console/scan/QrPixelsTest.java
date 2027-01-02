package cool.autoloop.console.scan;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.common.BitMatrix;
import com.google.zxing.qrcode.QRCodeWriter;
import org.junit.Test;
import static org.junit.Assert.*;
import java.util.Arrays;

public class QrPixelsTest {
  private static final String BIND = "autoloop://bind?token=" + repeat('a');
  private static final String OFFICIAL = "autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=" + repeat('a');
  private static String repeat(char c) { char[] a = new char[64]; Arrays.fill(a, c); return new String(a); }
  private int[] image(String... texts) throws Exception {
    int[] pixels = new int[500 * texts.length * 500]; Arrays.fill(pixels, 0xffffffff);
    for (int i = 0; i < texts.length; i++) {
      BitMatrix qr = new QRCodeWriter().encode(texts[i], BarcodeFormat.QR_CODE, 420, 420);
      for (int y = 0; y < 420; y++) for (int x = 0; x < 420; x++)
        pixels[(y + 40) * 500 * texts.length + i * 500 + x + 40] = qr.get(x, y) ? 0xff000000 : 0xffffffff;
    }
    return pixels;
  }
  private void failure(String code, int[] pixels, int w, int h) throws Exception {
    try { QrPixels.decode(pixels, w, h); fail("expected " + code); }
    catch (QrPixels.ScanFailure e) { assertEquals(code, e.code); assertFalse(e.getMessage().contains(BIND)); }
  }
  @Test public void syntheticBindingImage() throws Exception { assertEquals(BIND, QrPixels.decode(image(BIND), 500, 500)); }
  @Test public void officialFourParamBindingAccepted() throws Exception {
    for (String valid : new String[] {
      OFFICIAL,
      "autoloop://bind?token=" + repeat('a') + "&fp=abcdef&peer=peer1&route=https%3A%2F%2Frelay.example",
      "autoloop://bind?route=wss%3A%2F%2Frelay.example%3A8443&peer=peer1&fp=abcdef&token=" + repeat('a'),
      "autoloop://bind?route=http%3A%2F%2F127.0.0.1%3A50761&peer=peer1&fp=abcdef&token=" + repeat('a'),
      "  " + OFFICIAL + "  ",
    }) assertEquals(valid, QrPixels.decode(image(valid), 500, 500));
    assertEquals(OFFICIAL, QrPixels.decode(image("https://example.invalid/", OFFICIAL), 1000, 500));
  }
  @Test public void officialCodesAreAmbiguous() throws Exception {
    failure("AMBIGUOUS", image(OFFICIAL, BIND), 1000, 500);
    failure("AMBIGUOUS", image(OFFICIAL, "autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer2&fp=abcdef&token=" + repeat('b')), 1000, 500);
  }
  @Test public void officialMalformedExtraOrDuplicateParamsRejected() throws Exception {
    for (String bad : new String[] {
      OFFICIAL + "&extra=1",
      "autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&token=" + repeat('a') + "&token=" + repeat('b'),
      OFFICIAL + "&token=" + repeat('b'),
      "autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&token=" + repeat('a'),
      "autoloop://bind:1234?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=" + repeat('a'),
      "autoloop://bind/evil?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=" + repeat('a'),
      "autoloop://alice@bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=" + repeat('a'),
      OFFICIAL + "#extra",
      "autoloop://bind?route=http%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=" + repeat('a'),
      "autoloop://bind?route=https%3A%2F%2Frelay.example&peer=%20&fp=abcdef&token=" + repeat('a'),
      "autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=%61" + repeat('a').substring(1),
    }) failure("INVALID_BIND", image(bad), 500, 500);
  }
  @Test public void selfContainedHttpsAndPort() throws Exception {
    for (String origin : new String[] { "https://console.example.com", "https://console.example.com:8443", "http://127.0.0.1:50761", "http://[::1]:50761" }) {
      String payload = origin + "/mobile/#bind=" + repeat('a');
      assertEquals(payload, QrPixels.decode(image(payload), 500, 500));
    }
  }
  @Test public void newAndOldCodesAreAmbiguous() throws Exception {
    failure("AMBIGUOUS", image("https://console.example.com/mobile/#bind=" + repeat('a'), BIND), 1000, 500);
  }
  @Test public void unsafeAndExtraUrlContentRejected() throws Exception {
    for (String prefix : new String[] {
      "http://console.example.com/mobile/#bind=", "ftp://console.example.com/mobile/#bind=",
      "https://user@console.example.com/mobile/#bind=", "https://console.example.com/mobile/?#bind=",
      "https://console.example.com/mobile/?extra=1#bind=", "https://console.example.com/other/mobile/#bind=",
      "https://console.example.com/other/../mobile/#bind=", "https://console.example.com/%6dobile/#bind=",
      "https://%63onsole.example.com/mobile/#bind=", "https://console.example.com/mobile/#bind=%61",
    }) failure("INVALID_BIND", image(prefix + repeat('a')), 500, 500);
    for (String suffix : new String[] { "&x=1", "#extra", "&bind=" + repeat('b'), "%xy" })
      failure("INVALID_BIND", image("https://console.example.com/mobile/#bind=" + repeat('a') + suffix), 500, 500);
  }
  @Test public void barePayloadAndWhitespace() throws Exception { assertEquals("  " + repeat('b') + "  ", QrPixels.decode(image("  " + repeat('b') + "  "), 500, 500)); }
  @Test public void twoBindableCodesAreAmbiguous() throws Exception { failure("AMBIGUOUS", image(BIND, repeat('b')), 1000, 500); }
  @Test public void unrelatedCodeDoesNotHideBindableCode() throws Exception { assertEquals(BIND, QrPixels.decode(image("https://example.invalid/", BIND), 1000, 500)); }
  @Test public void unrelatedAndMalformedCodesRejected() throws Exception { failure("INVALID_BIND", image(BIND + "&extra=1"), 500, 500); }
  @Test public void noCode() throws Exception { int[] white = new int[500 * 500]; Arrays.fill(white, -1); failure("NO_QR", white, 500, 500); }
  @Test public void rotatedAndInvertedImages() throws Exception {
    int[] pixels = image(BIND); int[] rotated = new int[pixels.length];
    for (int y = 0; y < 500; y++) for (int x = 0; x < 500; x++) rotated[x * 500 + 499 - y] = pixels[y * 500 + x] ^ 0x00ffffff;
    assertEquals(BIND, QrPixels.decode(rotated, 500, 500));
  }
  @Test public void sampledDimensionsStayBounded() {
    assertEquals(1, QrImageSize.sample(800, 600));
    assertEquals(8, QrImageSize.sample(12000, 9000));
    assertEquals(64, QrImageSize.sample(100000, 100));
  }
}
