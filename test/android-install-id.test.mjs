import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('Android relay installation identity survives process restarts', t => {
  const source = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/vpn/AutoLoopVpnBridge.java', import.meta.url), 'utf8');
  const method = source.match(/private synchronized String ensureInstallId\(\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(method);
  const candidates = [process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin'), '/opt/homebrew/opt/openjdk/bin', '/opt/homebrew/opt/openjdk@17/bin', '/usr/local/opt/openjdk/bin', ''].filter(value => value !== undefined && value !== null);
  const bin = candidates.find(value => ['javac', 'java'].every(cmd => spawnSync(value ? path.join(value, cmd) : cmd, ['-version']).status === 0));
  if (bin === undefined) {
    assert.ok(!process.env.CI, 'CI requires a JDK');
    t.skip('JDK unavailable');
    return;
  }
  const tempRoot = new URL('../.tmp/', import.meta.url);
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(path.join(fileURLToPath(tempRoot), 'install-id-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = `import java.util.UUID;
class Context {
  static final int MODE_PRIVATE = 0;
  final SharedPreferences prefs = new SharedPreferences();
  SharedPreferences getSharedPreferences(String name, int mode) { return prefs; }
}
class SharedPreferences {
  String value;
  boolean writable = true;
  String getString(String key, String fallback) { return value == null ? fallback : value; }
  SharedPreferences edit() { return this; }
  SharedPreferences putString(String key, String next) { value = next; return this; }
  boolean commit() { return writable; }
}
public class InstallIdentityTest {
  private String installId;
  final Context context;
  InstallIdentityTest(Context context) { this.context = context; }
  Context getContext() { return context; }
  ${method}
  public static void main(String[] args) {
    Context context = new Context();
    String first = new InstallIdentityTest(context).ensureInstallId();
    String restarted = new InstallIdentityTest(context).ensureInstallId();
    if (!first.matches("apk_[0-9a-f]{32}") || !first.equals(restarted)) throw new AssertionError("identity changed");
    Context failed = new Context();
    failed.prefs.writable = false;
    try { new InstallIdentityTest(failed).ensureInstallId(); throw new AssertionError("write failure ignored"); }
    catch (IllegalStateException expected) { }
  }
}`;
  const file = path.join(dir, 'InstallIdentityTest.java');
  writeFileSync(file, fixture);
  const compiled = spawnSync(bin ? path.join(bin, 'javac') : 'javac', ['-d', dir, file], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.stderr);
  const run = spawnSync(bin ? path.join(bin, 'java') : 'java', ['-cp', dir, 'InstallIdentityTest'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
