import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SOURCE = 'cool/autoloop/console/auth/AutoLoopBiometric.java';

// Only the platform APIs are faked: javac compiles the production plugin unchanged.
const STUBS = {
  'android/content/Context.java': `package android.content;
public class Context {
  public static final String KEYGUARD_SERVICE = "keyguard";
  public android.app.KeyguardManager keyguard = new android.app.KeyguardManager();
  public androidx.biometric.BiometricManager biometric = new androidx.biometric.BiometricManager();
  public boolean throwService;
  public Object getSystemService(String name) {
    if (throwService) throw new IllegalStateException("service failure");
    return keyguard;
  }
}`,
  'android/app/KeyguardManager.java': `package android.app;
public class KeyguardManager {
  public boolean secure, throwSecure;
  public boolean isDeviceSecure() {
    if (throwSecure) throw new IllegalStateException("keyguard failure");
    return secure;
  }
}`,
  'android/app/Activity.java': `package android.app;
public class Activity { public void runOnUiThread(Runnable action) { action.run(); } }`,
  'androidx/biometric/BiometricManager.java': `package androidx.biometric;
public class BiometricManager {
  public static final int BIOMETRIC_SUCCESS = 0, BIOMETRIC_ERROR_HW_UNAVAILABLE = 1,
      BIOMETRIC_ERROR_NONE_ENROLLED = 11, BIOMETRIC_ERROR_NO_HARDWARE = 12,
      BIOMETRIC_ERROR_SECURITY_UPDATE_REQUIRED = 15, BIOMETRIC_ERROR_UNSUPPORTED = -2,
      BIOMETRIC_STATUS_UNKNOWN = -1;
  public static class Authenticators {
    public static final int BIOMETRIC_WEAK = 255, DEVICE_CREDENTIAL = 32768;
  }
  public int status = BIOMETRIC_ERROR_NO_HARDWARE, calls, throwAt;
  public static BiometricManager from(android.content.Context context) { return context.biometric; }
  public int canAuthenticate(int authenticators) {
    if (++calls == throwAt) throw new IllegalStateException("biometric failure");
    return status;
  }
}`,
  'androidx/biometric/BiometricPrompt.java': `package androidx.biometric;
public class BiometricPrompt {
  public static int prompts;
  public static AuthenticationCallback callback;
  public BiometricPrompt(android.app.Activity activity, java.util.concurrent.Executor executor,
      AuthenticationCallback value) { callback = value; }
  public void authenticate(PromptInfo info) { prompts++; }
  public static class AuthenticationResult {}
  public static class AuthenticationCallback {
    public void onAuthenticationSucceeded(AuthenticationResult result) {}
    public void onAuthenticationError(int code, CharSequence text) {}
    public void onAuthenticationFailed() {}
  }
  public static class PromptInfo {
    public static class Builder {
      public Builder setTitle(String text) { return this; }
      public Builder setSubtitle(String text) { return this; }
      public Builder setAllowedAuthenticators(int value) { return this; }
      public Builder setNegativeButtonText(String text) { return this; }
      public PromptInfo build() { return new PromptInfo(); }
    }
  }
}`,
  'androidx/core/content/ContextCompat.java': `package androidx.core.content;
public class ContextCompat {
  public static java.util.concurrent.Executor getMainExecutor(android.content.Context context) {
    return Runnable::run;
  }
}`,
  'com/getcapacitor/JSObject.java': `package com.getcapacitor;
public class JSObject {
  public Object ok;
  public JSObject put(String key, Object value) { ok = value; return this; }
}`,
  'com/getcapacitor/Plugin.java': `package com.getcapacitor;
public class Plugin {
  public android.content.Context context;
  public android.app.Activity activity = new android.app.Activity();
  public void load() {}
  public android.content.Context getContext() { return context; }
  public android.app.Activity getActivity() { return activity; }
}`,
  'com/getcapacitor/PluginCall.java': `package com.getcapacitor;
public class PluginCall {
  public JSObject result;
  public String error;
  public int resolved, rejected;
  public void resolve(JSObject value) { result = value; resolved++; }
  public void reject(String code, String message) { error = code; rejected++; }
}`,
  'com/getcapacitor/PluginMethod.java': 'package com.getcapacitor; public @interface PluginMethod {}',
  'com/getcapacitor/annotation/CapacitorPlugin.java': `package com.getcapacitor.annotation;
public @interface CapacitorPlugin { String name(); }`,
  'cool/autoloop/console/auth/AutoLoopBridge.java': `package cool.autoloop.console.auth;
public class AutoLoopBridge {
  public static final String BIOMETRIC_SHIM = "";
  public static void inject(com.getcapacitor.Plugin plugin, String shim) {}
}`,
  'BiometricHarness.java': `import android.content.Context;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import com.getcapacitor.PluginCall;
import cool.autoloop.console.auth.AutoLoopBiometric;

public class BiometricHarness {
  private static void check(boolean condition, String message) {
    if (!condition) throw new AssertionError(message);
  }
  public static void main(String[] args) {
    String scenario = args[0];
    Context context = new Context();
    context.biometric.status = Integer.parseInt(args[1]);
    boolean verify = scenario.startsWith("verify-");
    boolean allowed = scenario.equals("unprotected") || scenario.equals("verify-unprotected");
    if (scenario.contains("secure")) context.keyguard.secure = true;
    if (scenario.contains("missing-keyguard")) context.keyguard = null;
    if (scenario.contains("keyguard-error")) context.keyguard.throwSecure = true;
    if (scenario.contains("service-error")) context.throwService = true;
    if (scenario.contains("biometric-error")) context.biometric.throwAt = verify ? 4 : 1;
    AutoLoopBiometric plugin = new AutoLoopBiometric();
    plugin.context = scenario.contains("null-context") ? null : context;
    PluginCall call = new PluginCall();
    if (verify) plugin.nativeVerify(call); else plugin.nativeIsUnprotected(call);
    if (scenario.startsWith("verify-prompt")) {
      check(BiometricPrompt.prompts == 1, "available authentication must show a prompt");
      check(call.resolved == 0 && call.rejected == 0, "must await system authentication");
      BiometricPrompt.callback.onAuthenticationFailed();
      check(call.resolved == 0 && call.rejected == 0, "non-match must not unlock");
      if (scenario.equals("verify-prompt-success")) {
        BiometricPrompt.callback.onAuthenticationSucceeded(new BiometricPrompt.AuthenticationResult());
        check(call.resolved == 1 && call.rejected == 0 && Boolean.TRUE.equals(call.result.ok),
            "system success must unlock");
      } else {
        BiometricPrompt.callback.onAuthenticationError(5, "cancelled");
        check(call.resolved == 0 && call.rejected == 1, "system cancellation must reject");
      }
    } else if (verify && !allowed) {
      check(call.resolved == 0 && call.rejected == 1, "unavailable protected/unknown device must reject");
      check("AUTOLOOP_BIOMETRIC_UNAVAILABLE".equals(call.error), "must report unavailable");
    } else {
      check(call.resolved == 1 && call.rejected == 0, "query/confirmed unprotected device must resolve once");
      check(Boolean.valueOf(allowed).equals(call.result.ok), "unexpected unprotected decision");
    }
    if (verify && !scenario.startsWith("verify-prompt")) {
      check(BiometricPrompt.prompts == 0, "unavailable authentication must not show a prompt");
    }
    System.out.println("OK " + scenario);
  }
}`,
};

test('native biometric decisions execute the production Java plugin', async t => {
  const options = { cwd: ROOT, encoding: 'utf8', timeout: 30_000 };
  const available = ['javac', 'java'].every(command => spawnSync(command, ['-version'], options).status === 0);
  if (!available) {
    assert.ok(!process.env.CI, 'CI requires a JDK to execute native biometric behavior tests');
    t.skip('JDK unavailable; native biometric behavior has not been verified');
    return;
  }
  const tempRoot = path.join(ROOT, '.tmp');
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tempRoot, 'biometric-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const production = readFileSync(path.join(ROOT, 'mobile/app/native/java', SOURCE), 'utf8');
  function compile(name, source) {
    const target = path.join(dir, name);
    const files = Object.entries({ ...STUBS, [SOURCE]: source }).map(([relative, text]) => {
      const file = path.join(target, relative);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      return file;
    });
    const result = spawnSync('javac', ['-encoding', 'UTF-8', '-d', target, ...files], options);
    assert.equal(result.status, 0, `Java compilation failed: ${result.stderr}`);
    return target;
  }
  const compiled = compile('production', production);
  const scenarios = [
    ['unprotected', 12], ['unprotected', 11],
    ['secure', 12], ['secure', 11],
    ...[0, 1, 15, -1, -2].map(status => ['unknown', status]),
    ['null-context', 12], ['missing-keyguard', 12],
    ['keyguard-error', 12], ['service-error', 12], ['biometric-error', 12],
    ['verify-unprotected', 12], ['verify-unprotected', 11],
    ['verify-secure', 12], ['verify-secure', 11], ['verify-unknown', -1],
    ['verify-null-context', 12], ['verify-missing-keyguard', 12],
    ['verify-keyguard-error', 12], ['verify-biometric-error', 12],
    ['verify-prompt-success', 0], ['verify-prompt-cancel', 0],
  ];
  for (const [scenario, status] of scenarios) {
    await t.test(`${scenario} (biometric status ${status})`, () => {
      const result = spawnSync('java', ['-cp', compiled, 'BiometricHarness', scenario, String(status)], options);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /^OK /);
    });
  }

  const mutations = [
    ['inverted-keyguard', 'keyguard.isDeviceSecure()', '!keyguard.isDeviceSecure()', 'unprotected'],
    ['always-locked', 'return biometric ==', 'return false && biometric ==', 'unprotected'],
    ['missing-verify-fallback', 'if (isUnprotected(context))', 'if (false)', 'verify-unprotected'],
    ['unsafe-verify-fallback', 'if (isUnprotected(context))', 'if (true)', 'verify-secure'],
  ];
  for (const [name, before, after, scenario] of mutations) {
    await t.test(`regression detects ${name}`, () => {
      assert.ok(production.includes(before), `mutation target missing: ${before}`);
      const mutant = compile(name, production.replace(before, after));
      const result = spawnSync('java', ['-cp', mutant, 'BiometricHarness', scenario, '12'], options);
      assert.equal(result.status, 1, `mutation survived or did not execute: ${result.stderr}`);
      assert.match(result.stderr, /java.lang.AssertionError/);
    });
  }
});
