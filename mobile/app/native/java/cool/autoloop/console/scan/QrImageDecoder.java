package cool.autoloop.console.scan;

import android.content.ContentResolver;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.net.Uri;
import androidx.exifinterface.media.ExifInterface;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;

/** Reads only temporary picker grants; keeps neither the URI nor the image. */
public final class QrImageDecoder {
  private static InputStream open(ContentResolver resolver, Uri uri) throws IOException {
    InputStream stream = resolver.openInputStream(uri);
    if (stream == null) throw new IOException("IMAGE_ERROR");
    return new FilterInputStream(stream) {
      private long remaining = 24L * 1024 * 1024;
      private void used(long count) throws IOException {
        remaining -= Math.max(0, count);
        if (remaining < 0) throw new IOException("IMAGE_ERROR");
      }
      @Override public int read() throws IOException { int b = in.read(); if (b >= 0) used(1); return b; }
      @Override public int read(byte[] b, int off, int len) throws IOException {
        int count = in.read(b, off, (int) Math.min(len, remaining + 1)); used(count); return count;
      }
      @Override public long skip(long n) throws IOException { long count = in.skip(Math.min(n, remaining + 1)); used(count); return count; }
    };
  }
  public static String decode(ContentResolver resolver, Uri uri) throws Exception {
    Bitmap bitmap = null; Bitmap oriented = null;
    try {
      BitmapFactory.Options options = new BitmapFactory.Options(); options.inJustDecodeBounds = true;
      try (InputStream stream = open(resolver, uri)) { BitmapFactory.decodeStream(stream, null, options); }
      if (options.outWidth <= 0 || options.outHeight <= 0 || options.outWidth > 100000 || options.outHeight > 100000)
        throw new IOException("IMAGE_ERROR");
      options.inSampleSize = QrImageSize.sample(options.outWidth, options.outHeight);
      options.inJustDecodeBounds = false; options.inPreferredConfig = Bitmap.Config.ARGB_8888;
      try (InputStream stream = open(resolver, uri)) { bitmap = BitmapFactory.decodeStream(stream, null, options); }
      if (bitmap == null || bitmap.getWidth() > QrImageSize.MAX_EDGE || bitmap.getHeight() > QrImageSize.MAX_EDGE)
        throw new IOException("IMAGE_ERROR");
      int orientation;
      try (InputStream stream = open(resolver, uri)) {
        orientation = new ExifInterface(stream).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
      }
      Matrix matrix = new Matrix();
      switch (orientation) {
        case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: matrix.setScale(-1, 1); break;
        case ExifInterface.ORIENTATION_ROTATE_180: matrix.setRotate(180); break;
        case ExifInterface.ORIENTATION_FLIP_VERTICAL: matrix.setScale(1, -1); break;
        case ExifInterface.ORIENTATION_TRANSPOSE: matrix.setRotate(90); matrix.postScale(-1, 1); break;
        case ExifInterface.ORIENTATION_ROTATE_90: matrix.setRotate(90); break;
        case ExifInterface.ORIENTATION_TRANSVERSE: matrix.setRotate(270); matrix.postScale(-1, 1); break;
        case ExifInterface.ORIENTATION_ROTATE_270: matrix.setRotate(270); break;
        default: break;
      }
      oriented = matrix.isIdentity() ? bitmap : Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, false);
      int width = oriented.getWidth(), height = oriented.getHeight();
      int[] pixels = new int[width * height];
      oriented.getPixels(pixels, 0, width, 0, 0, width, height);
      return QrPixels.decode(pixels, width, height);
    } finally {
      if (oriented != null && oriented != bitmap) oriented.recycle();
      if (bitmap != null) bitmap.recycle();
    }
  }
  private QrImageDecoder() {}
}
