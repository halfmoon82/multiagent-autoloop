package cool.autoloop.console.scan;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.zxing.client.android.Intents;
import com.journeyapps.barcodescanner.ScanIntentResult;
import com.journeyapps.barcodescanner.ScanOptions;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "AutoloopQrScan", permissions = @Permission(alias = "camera", strings = Manifest.permission.CAMERA))
public class AutoloopQrScan extends Plugin {
  private final Handler main = new Handler(Looper.getMainLooper());
  private final ExecutorService decoder = Executors.newSingleThreadExecutor();
  private PluginCall pending;
  private Runnable watchdog;
  private boolean timedOut;

  private boolean begin(PluginCall call) {
    if (pending != null) { call.resolve(new JSObject().put("error", "BUSY")); return false; }
    pending = call;
    timedOut = false;
    // Capacitor associates Activity callbacks with the last call. Keep the slot until
    // that Activity returns, even after timeout, so an old result cannot reach a retry.
    watchdog = () -> { if (pending == call) { timedOut = true; call.resolve(new JSObject().put("error", "timeout")); } };
    main.postDelayed(watchdog, 120000);
    return true;
  }
  private void finish(PluginCall call, JSObject result) {
    if (call == null || pending != call) return;
    main.removeCallbacks(watchdog); pending = null; watchdog = null;
    if (!timedOut) call.resolve(result);
  }
  @PluginMethod public void startCamera(PluginCall call) {
    main.post(() -> {
      if (!begin(call)) return;
      if (getPermissionState("camera") != PermissionState.GRANTED) requestPermissionForAlias("camera", call, "cameraPermission");
      else launchCamera(call);
    });
  }
  @PermissionCallback private void cameraPermission(PluginCall call) {
    if (pending != call) return;
    if (timedOut) { finish(call, new JSObject().put("cancelled", true)); return; }
    if (getPermissionState("camera") != PermissionState.GRANTED) finish(call, new JSObject().put("error", "PERMISSION_DENIED"));
    else launchCamera(call);
  }
  private void launchCamera(PluginCall call) {
    try {
      ScanOptions options = new ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
          .setPrompt("扫描 NoMoTo 绑定码").setBeepEnabled(false).setBarcodeImageEnabled(false)
          .setOrientationLocked(false).setTimeout(90000);
      options.addExtra(Intents.Scan.SHOW_MISSING_CAMERA_PERMISSION_DIALOG, false);
      startActivityForResult(call, options.createScanIntent(getContext()), "cameraResult");
    } catch (Exception ignored) { finish(call, new JSObject().put("error", "CAMERA_ERROR")); }
  }
  @ActivityCallback private void cameraResult(PluginCall call, ActivityResult result) {
    if (pending != call || call == null) return;
    Intent data = result.getData();
    if (data != null && data.getBooleanExtra(Intents.Scan.MISSING_CAMERA_PERMISSION, false))
      finish(call, new JSObject().put("error", "PERMISSION_DENIED"));
    else if (data != null && data.getBooleanExtra(Intents.Scan.TIMEOUT, false))
      finish(call, new JSObject().put("error", "timeout"));
    else {
      ScanIntentResult scan = ScanIntentResult.parseActivityResult(result.getResultCode(), data);
      finish(call, scan.getContents() == null ? new JSObject().put("cancelled", true) : new JSObject().put("text", scan.getContents()));
    }
  }
  @PluginMethod public void pickImage(PluginCall call) {
    main.post(() -> launchPicker(call));
  }
  private void launchPicker(PluginCall call) {
    if (!begin(call)) return;
    try {
      Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("image/*")
          .addCategory(Intent.CATEGORY_OPENABLE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
      startActivityForResult(call, intent, "imageResult");
    } catch (Exception ignored) { finish(call, new JSObject().put("error", "IMAGE_ERROR")); }
  }
  @ActivityCallback private void imageResult(PluginCall call, ActivityResult result) {
    if (pending != call || call == null) return;
    if (result.getResultCode() != Activity.RESULT_OK) { finish(call, new JSObject().put("cancelled", true)); return; }
    Uri uri = result.getData() == null ? null : result.getData().getData();
    if (uri == null || !"content".equals(uri.getScheme())) { finish(call, new JSObject().put("error", "IMAGE_ERROR")); return; }
    decoder.execute(() -> {
      JSObject reply;
      try { reply = new JSObject().put("text", QrImageDecoder.decode(getContext().getContentResolver(), uri)); }
      catch (QrPixels.ScanFailure error) { reply = new JSObject().put("error", error.code); }
      catch (Exception | OutOfMemoryError ignored) { reply = new JSObject().put("error", "IMAGE_ERROR"); }
      final JSObject value = reply;
      main.post(() -> finish(call, value));
    });
  }
  @Override protected void handleOnDestroy() {
    if (pending != null) finish(pending, new JSObject().put("cancelled", true));
    decoder.shutdownNow();
    super.handleOnDestroy();
  }
}
