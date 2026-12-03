package cool.autoloop.console.scan;

public final class QrImageSize {
  public static final int MAX_EDGE = 2048;
  public static int sample(int width, int height) {
    int sample = 1;
    while ((Math.max(width, height) + (long) sample - 1) / sample > MAX_EDGE) sample *= 2;
    return sample;
  }
  private QrImageSize() {}
}
