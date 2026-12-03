package cool.autoloop.console.update;

import java.io.File;
import java.io.FileOutputStream;
import org.junit.Test;
import static org.junit.Assert.*;

public class UpdateVerifierTest {
  // "abc" 的 SHA-256（FIPS 180 标准测试向量）
  private static final String ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

  private File file(String content) throws Exception {
    File f = File.createTempFile("update", ".apk");
    f.deleteOnExit();
    try (FileOutputStream out = new FileOutputStream(f)) { out.write(content.getBytes("UTF-8")); }
    return f;
  }

  @Test public void onlyGithubHttpsUrlsAreAllowed() {
    assertTrue(UpdateVerifier.isAllowedUrl("https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v1.6.0/nomoto-v1.6.0.apk"));
    for (String bad : new String[] { null, "", "http://github.com/x/y.apk", "https://evil.example/github.com/x.apk",
        "https://github.com.evil.example/x.apk", "file:///sdcard/x.apk", "https://github.com/../etc/passwd" }) {
      assertFalse(String.valueOf(bad), UpdateVerifier.isAllowedUrl(bad));
    }
  }

  @Test public void apkNameCannotTraversePaths() {
    assertTrue(UpdateVerifier.isSafeApkName("nomoto-v1.6.0.apk"));
    for (String bad : new String[] { null, "", "../nomoto-v1.apk", "nomoto-/../x.apk", "x.apk", "nomoto-v1.6.0.apk.sh", "nomoto-v1 6.apk", "a/nomoto-v1.apk" }) {
      assertFalse(String.valueOf(bad), UpdateVerifier.isSafeApkName(bad));
    }
  }

  @Test public void parsesSha256sumLineAndBareDigest() {
    assertEquals(ABC, UpdateVerifier.parseSha256(ABC + "  nomoto-v1.6.0.apk\n"));
    assertEquals(ABC, UpdateVerifier.parseSha256(ABC.toUpperCase() + "\n"));
    assertNull(UpdateVerifier.parseSha256("not a digest"));
    assertNull(UpdateVerifier.parseSha256("abc123"));
    assertNull(UpdateVerifier.parseSha256(null));
  }

  @Test public void matchesOnlyTheExactDigest() throws Exception {
    File f = file("abc");
    assertEquals(ABC, UpdateVerifier.sha256Hex(f));
    assertTrue(UpdateVerifier.matches(f, ABC));
    assertTrue(UpdateVerifier.matches(f, ABC.toUpperCase()));
    assertFalse(UpdateVerifier.matches(file("abd"), ABC));
    assertFalse(UpdateVerifier.matches(f, null));
  }
}
