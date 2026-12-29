package cool.autoloop.console.vpn;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import android.app.DownloadManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Environment;

import cool.autoloop.console.auth.AutoLoopSecureStorage;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Collections;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 应用内用户态专属加密连接桥（绝不接管操作系统级全局隧道，零全局网卡注册）：
 * 1) 承担同 Wi-Fi 私网 UDP 发现（NOMOTO_WIFI_DISCOVER_V1）与 6 位对位码 X25519 + HKDF-SHA256 / AES/GCM/NoPadding 零明文令牌兑换，
 *    绕开 WebView https://localhost 混合内容限制；
 * 2) 承担应用内已授权设备请求转发（严格限定 /api/mobile/* 路径，优先同网直连、受阻自动无缝切官方 vpn-service 中转）；
 * 3) 解绑设备（disconnectPeer）时秒级主动中断该控制台全部在途流并清除内存凭证。
 */
@CapacitorPlugin(name = "AutoloopVpn")
public class AutoLoopVpnBridge extends Plugin {
  private static final String DISCOVER_MAGIC = "NOMOTO_WIFI_DISCOVER_V1";
  private static final int GCM_TAG_BITS = 128;
  private static final SecureRandom RNG = new SecureRandom();

  private final ExecutorService ioPool = Executors.newCachedThreadPool();
  private final Map<String, Set<HttpURLConnection>> activeConnections = new ConcurrentHashMap<>();
  private volatile String installId = null;

  private synchronized String ensureInstallId() {
    if (installId == null) {
      SharedPreferences prefs = getContext().getSharedPreferences("nomoto_vpn_install", Context.MODE_PRIVATE);
      String saved = prefs.getString("install_id", null);
      if (saved == null || saved.isEmpty()) {
        saved = "apk_" + UUID.randomUUID().toString().replace("-", "");
        if (!prefs.edit().putString("install_id", saved).commit()) {
          throw new IllegalStateException("Unable to persist installation identity");
        }
      }
      installId = saved;
    }
    return installId;
  }

  private static boolean isAllowedMobilePath(String rawPath) {
    if (rawPath == null || !rawPath.startsWith("/") || rawPath.startsWith("//")) return false;
    if (rawPath.contains("\\") || rawPath.contains("\0") || rawPath.contains("\r") || rawPath.contains("\n")) {
      return false;
    }
    String pathOnly = rawPath.split("[?#]", 2)[0];
    String lower = pathOnly.toLowerCase();
    if (pathOnly.contains("..") || lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c")) {
      return false;
    }
    return pathOnly.startsWith("/api/mobile/");
  }

  private static final byte[] X25519_SPKI_PREFIX = {0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00};

  private static byte[] hkdfSha256(byte[] ikm, byte[] salt, byte[] info, int length) throws Exception {
    Mac prkMac = Mac.getInstance("HmacSHA256");
    prkMac.init(new SecretKeySpec(salt, "HmacSHA256"));
    byte[] prk = prkMac.doFinal(ikm);

    Mac okmMac = Mac.getInstance("HmacSHA256");
    okmMac.init(new SecretKeySpec(prk, "HmacSHA256"));
    ByteArrayOutputStream out = new ByteArrayOutputStream(length);
    byte[] prev = new byte[0];
    int counter = 1;
    while (out.size() < length) {
      okmMac.reset();
      okmMac.update(prev);
      okmMac.update(info);
      okmMac.update((byte) counter++);
      prev = okmMac.doFinal();
      int copyLen = Math.min(prev.length, length - out.size());
      out.write(prev, 0, copyLen);
    }
    return out.toByteArray();
  }

  private static JSONObject encryptEnvelope(byte[] key, JSONObject payload, String aad) throws Exception {
    byte[] iv = new byte[12];
    RNG.nextBytes(iv);
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(GCM_TAG_BITS, iv));
    cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
    byte[] sealed = cipher.doFinal(payload.toString().getBytes(StandardCharsets.UTF_8));
    int ctLen = sealed.length - 16;
    byte[] ct = new byte[ctLen];
    byte[] tag = new byte[16];
    System.arraycopy(sealed, 0, ct, 0, ctLen);
    System.arraycopy(sealed, ctLen, tag, 0, 16);

    Base64.Encoder b64u = Base64.getUrlEncoder().withoutPadding();
    JSONObject env = new JSONObject();
    env.put("iv", b64u.encodeToString(iv));
    env.put("ciphertext", b64u.encodeToString(ct));
    env.put("tag", b64u.encodeToString(tag));
    return env;
  }

  private static JSONObject decryptEnvelope(byte[] key, JSONObject env, String aad) throws Exception {
    Base64.Decoder b64u = Base64.getUrlDecoder();
    byte[] iv = b64u.decode(env.getString("iv"));
    byte[] ct = b64u.decode(env.getString("ciphertext"));
    byte[] tag = b64u.decode(env.getString("tag"));
    byte[] sealed = new byte[ct.length + tag.length];
    System.arraycopy(ct, 0, sealed, 0, ct.length);
    System.arraycopy(tag, 0, sealed, ct.length, tag.length);

    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(GCM_TAG_BITS, iv));
    cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
    byte[] plain = cipher.doFinal(sealed);
    return new JSONObject(new String(plain, StandardCharsets.UTF_8));
  }

  private static byte[] readAll(InputStream in) throws Exception {
    if (in == null) return new byte[0];
    ByteArrayOutputStream bos = new ByteArrayOutputStream();
    byte[] buf = new byte[8192];
    int n;
    while ((n = in.read(buf)) >= 0) bos.write(buf, 0, n);
    return bos.toByteArray();
  }

  @PluginMethod
  public void discoverWifi(PluginCall call) {
    final String host = call.getString("host", "255.255.255.255");
    final int udpPort = call.getInt("udpPort", 41761);
    final int timeoutMs = call.getInt("timeoutMs", 800);
    android.util.Log.w("NomotoDiscover", "discoverWifi called host=" + host + " port=" + udpPort);
    ioPool.execute(() -> {
      JSObject out = new JSObject();
      out.put("found", false);
      if (udpPort > 0) {
        try (DatagramSocket socket = new DatagramSocket()) {
          socket.setBroadcast(true);
          byte[] probe = DISCOVER_MAGIC.getBytes(StandardCharsets.UTF_8);
          JSObject found = null;
          try {
            socket.send(new DatagramPacket(probe, probe.length, InetAddress.getByName(host), udpPort));
            found = receiveDiscoverReply(socket, Math.max(200, timeoutMs));
          } catch (Exception broadcastFailed) {
            android.util.Log.w("NomotoDiscover", "broadcast failed: " + broadcastFailed);
          }
          // 路由器常丢弃 UDP 广播（AP 隔离）：广播无回应时，向本机所在 /24 逐个单播探测。
          // shortcut: 只覆盖 /24 私网段，更大网段需用备用绑定码，何时升级：出现非 /24 的家庭网络。
          if (found == null) {
            byte[] self = localIpv4Prefix();
            android.util.Log.w("NomotoDiscover", "unicast sweep prefix=" + (self == null ? "null" : (self[0] & 255) + "." + (self[1] & 255) + "." + (self[2] & 255)));
            if (self != null) {
              for (int i = 1; i <= 254; i++) {
                byte[] ip = {self[0], self[1], self[2], (byte) i};
                try {
                  socket.send(new DatagramPacket(probe, probe.length, InetAddress.getByAddress(ip), udpPort));
                } catch (Exception oneFailed) {
                  android.util.Log.w("NomotoDiscover", "send failed: " + oneFailed);
                }
              }
              found = receiveDiscoverReply(socket, 1500);
            }
          }
          if (found != null) out = found;
        } catch (Exception ignored) {
          android.util.Log.w("NomotoDiscover", "discover failed: " + ignored);
        }
      }
      call.resolve(out);
    });
  }

  /** 等一个发现回包；超时返回 null。只接受协议字段合法的 JSON，杂包忽略。 */
  private JSObject receiveDiscoverReply(DatagramSocket socket, int timeoutMs) {
    long deadline = System.currentTimeMillis() + timeoutMs;
    byte[] recv = new byte[4096];
    while (true) {
      long left = deadline - System.currentTimeMillis();
      if (left <= 0) return null;
      try {
        socket.setSoTimeout((int) left);
        DatagramPacket reply = new DatagramPacket(recv, recv.length);
        socket.receive(reply);
        JSONObject parsed = new JSONObject(new String(reply.getData(), 0, reply.getLength(), StandardCharsets.UTF_8));
        if (!"nomoto-wifi-pair-v1".equals(parsed.optString("protocol")) || parsed.optInt("tcpPort", 0) <= 0) continue;
        JSObject out = new JSObject();
        out.put("found", true);
        out.put("host", reply.getAddress().getHostAddress());
        out.put("tcpPort", parsed.optInt("tcpPort", 0));
        out.put("consoleId", parsed.optString("consoleId", ""));
        out.put("consoleName", parsed.optString("consoleName", "同 Wi-Fi 控制台"));
        out.put("peerId", parsed.optString("peerId", ""));
        out.put("hostPubKeyFp", parsed.optString("hostPubKeyFp", ""));
        return out;
      } catch (java.net.SocketTimeoutException e) {
        return null;
      } catch (Exception e) {
        // 非本协议的包：继续等
      }
    }
  }

  /** 取 Wi-Fi 网卡（wlan*）的私网 IPv4 前三字节；蜂窝等其他网卡不参与（配对只发生在同一 Wi-Fi 内）。 */
  private byte[] localIpv4Prefix() throws java.net.SocketException {
    for (java.net.NetworkInterface nif : Collections.list(java.net.NetworkInterface.getNetworkInterfaces())) {
      if (!nif.isUp() || !nif.getName().startsWith("wlan")) continue;
      for (InetAddress a : Collections.list(nif.getInetAddresses())) {
        if (a instanceof java.net.Inet4Address && a.isSiteLocalAddress()) return a.getAddress();
      }
    }
    return null;
  }

  /** 明文 HTTP 只许发往私网 IPv4 字面量（应用清单放开了 cleartext，这里是唯一的收口）。 */
  static boolean isPrivateIpv4Literal(String host) {
    if (host == null || !host.matches("^\\d{1,3}(\\.\\d{1,3}){3}$")) return false;
    try {
      InetAddress a = InetAddress.getByName(host);
      return a instanceof java.net.Inet4Address && a.isSiteLocalAddress();
    } catch (Exception e) {
      return false;
    }
  }

  @PluginMethod
  public void exchangeWifiPair(PluginCall call) {
    final String host = call.getString("host", "");
    final int tcpPort = call.getInt("tcpPort", 0);
    final String pairCode = call.getString("pairCode", "");
    final String deviceName = call.getString("name", "Android 设备");
    final String platform = call.getString("platform", "Android");

    if (host == null || !isPrivateIpv4Literal(host) || tcpPort <= 0 || pairCode == null || !pairCode.matches("^\\d{6}$")) {
      call.reject("请输入有效的同 Wi-Fi 控制台地址与 6 位数字对位码", "INVALID_PAIR_INPUT");
      return;
    }

    ioPool.execute(() -> {
      try {
        URL discUrl = new URL("http://" + host + ":" + tcpPort + "/pair/discover");
        HttpURLConnection discConn = (HttpURLConnection) discUrl.openConnection();
        discConn.setConnectTimeout(2000);
        discConn.setReadTimeout(2000);
        if (discConn.getResponseCode() != 200) {
          call.reject("局域网配对窗口未开启或已过期", "DISCOVER_DENIED");
          return;
        }
        JSONObject hello = new JSONObject(new String(readAll(discConn.getInputStream()), StandardCharsets.UTF_8));
        String challengeId = hello.getString("challengeId");
        String serverPubB64 = hello.getString("serverPubKey");

        // 系统 JCA 在部分机型（含 vivo）没有 X25519：改用已随 security-crypto 打进包里的 Tink。
        // 线上格式是 SPKI DER = 固定 12 字节前缀 + 32 字节裸公钥。
        byte[] clientPriv = com.google.crypto.tink.subtle.X25519.generatePrivateKey();
        byte[] clientPubRaw = com.google.crypto.tink.subtle.X25519.publicFromPrivate(clientPriv);
        byte[] clientSpki = new byte[X25519_SPKI_PREFIX.length + 32];
        System.arraycopy(X25519_SPKI_PREFIX, 0, clientSpki, 0, X25519_SPKI_PREFIX.length);
        System.arraycopy(clientPubRaw, 0, clientSpki, X25519_SPKI_PREFIX.length, 32);
        String clientPubB64 = Base64.getUrlEncoder().withoutPadding().encodeToString(clientSpki);

        byte[] serverSpki = Base64.getUrlDecoder().decode(serverPubB64);
        if (serverSpki.length != X25519_SPKI_PREFIX.length + 32
            || !java.util.Arrays.equals(java.util.Arrays.copyOf(serverSpki, X25519_SPKI_PREFIX.length), X25519_SPKI_PREFIX)) {
          call.reject("控制台临时公钥格式无效", "INVALID_PUBLIC_KEY");
          return;
        }
        byte[] sharedSecret = com.google.crypto.tink.subtle.X25519.computeSharedSecret(
            clientPriv, java.util.Arrays.copyOfRange(serverSpki, X25519_SPKI_PREFIX.length, serverSpki.length));

        byte[] codeBytes = pairCode.getBytes(StandardCharsets.UTF_8);
        ByteBuffer ikmBuf = ByteBuffer.allocate(sharedSecret.length + codeBytes.length);
        ikmBuf.put(sharedSecret);
        ikmBuf.put(codeBytes);
        byte[] salt = MessageDigest.getInstance("SHA-256")
            .digest((challengeId + ":" + clientPubB64 + ":" + serverPubB64).getBytes(StandardCharsets.UTF_8));

        byte[] clientKey = hkdfSha256(ikmBuf.array(), salt,
            "nomoto-wifi-pair-v1:client-req".getBytes(StandardCharsets.UTF_8), 32);
        byte[] serverKey = hkdfSha256(ikmBuf.array(), salt,
            "nomoto-wifi-pair-v1:server-res".getBytes(StandardCharsets.UTF_8), 32);

        JSONObject innerReq = new JSONObject();
        innerReq.put("name", deviceName);
        innerReq.put("platform", platform);
        innerReq.put("deviceInstallId", ensureInstallId());

        JSONObject sealedReq = encryptEnvelope(clientKey, innerReq, "req:" + challengeId);
        sealedReq.put("challengeId", challengeId);
        sealedReq.put("clientPubKey", clientPubB64);

        URL exUrl = new URL("http://" + host + ":" + tcpPort + "/pair/exchange");
        HttpURLConnection exConn = (HttpURLConnection) exUrl.openConnection();
        exConn.setRequestMethod("POST");
        exConn.setDoOutput(true);
        exConn.setConnectTimeout(3000);
        exConn.setReadTimeout(3000);
        exConn.setRequestProperty("Content-Type", "application/json");
        byte[] reqBytes = sealedReq.toString().getBytes(StandardCharsets.UTF_8);
        try (OutputStream os = exConn.getOutputStream()) {
          os.write(reqBytes);
        }

        int code = exConn.getResponseCode();
        byte[] rawResp = readAll(code >= 400 ? exConn.getErrorStream() : exConn.getInputStream());
        JSONObject respObj = new JSONObject(new String(rawResp, StandardCharsets.UTF_8));
        if (code != 200) {
          call.reject(respObj.optString("error", "6 位对位码验证未通过"), respObj.optString("code", "PAIR_FAILED"));
          return;
        }

        JSONObject plain = decryptEnvelope(serverKey, respObj, "res:" + challengeId);
        JSObject result = JSObject.fromJSONObject(plain);
        call.resolve(result);
      } catch (Exception e) {
        call.reject("局域网加密配对失败：" + e.getMessage(), "PAIR_EXCEPTION");
      }
    });
  }

  @PluginMethod
  public void bindOfficialCode(PluginCall call) {
    final String bindCode = call.getString("bindCode", "");
    final String deviceName = call.getString("name", "Android 设备");
    final String platform = call.getString("platform", "Android");
    if (bindCode == null || !bindCode.trim().startsWith("autoloop://bind?")) {
      call.reject("不是有效的官方通道绑定码", "BINDING_INVALID");
      return;
    }
    ioPool.execute(() -> {
      try {
        URI uri = new URI(bindCode.trim());
        String rawQuery = uri.getRawQuery();
        String route = "";
        String peer = "";
        String fp = "";
        String token = "";
        if (rawQuery != null) {
          for (String pair : rawQuery.split("&")) {
            int idx = pair.indexOf('=');
            if (idx <= 0) continue;
            String k = URLDecoder.decode(pair.substring(0, idx), StandardCharsets.UTF_8.name());
            String v = URLDecoder.decode(pair.substring(idx + 1), StandardCharsets.UTF_8.name());
            if ("route".equals(k)) route = v;
            else if ("peer".equals(k)) peer = v;
            else if ("fp".equals(k)) fp = v;
            else if ("token".equals(k)) token = v;
          }
        }
        if (route.isEmpty() || peer.isEmpty() || fp.isEmpty() || !token.matches("^[0-9a-f]{64}$")) {
          call.reject("官方通道绑定码缺少必要寻址参数", "BINDING_INVALID");
          return;
        }
        String instId = ensureInstallId();
        String bindUrl = route.replaceAll("/+$", "") + "/v1/relay/"
            + URLEncoder.encode(peer, StandardCharsets.UTF_8.name()) + "/api/mobile/bind";
        HttpURLConnection conn = (HttpURLConnection) new URL(bindUrl).openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(10000);
        conn.setRequestProperty("Accept", "application/json");
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("x-console-request", "1");
        conn.setRequestProperty("x-device-install-id", instId);
        conn.setRequestProperty("x-vpn-peer-fp", fp);

        JSONObject body = new JSONObject();
        body.put("backupCode", bindCode.trim());
        body.put("name", deviceName);
        body.put("platform", platform);
        body.put("deviceInstallId", instId);
        try (OutputStream os = conn.getOutputStream()) {
          os.write(body.toString().getBytes(StandardCharsets.UTF_8));
        }

        int st = conn.getResponseCode();
        byte[] rawResp = readAll(st >= 400 ? conn.getErrorStream() : conn.getInputStream());
        JSONObject parsed = new JSONObject(new String(rawResp, StandardCharsets.UTF_8));
        if (st < 200 || st >= 300) {
          call.reject(parsed.optString("error", "绑定失败（" + st + "）"), parsed.optString("code", "BIND_FAILED"));
          return;
        }
        parsed.put("peerId", peer);
        parsed.put("hostPubKeyFp", fp);
        parsed.put("vpnRoute", route);
        call.resolve(JSObject.fromJSONObject(parsed));
      } catch (Exception e) {
        call.reject("官方通道绑定失败：" + e.getMessage(), "BIND_EXCEPTION");
      }
    });
  }

  @PluginMethod
  public void proxyMobileRequest(PluginCall call) {
    final String consoleId = call.getString("consoleId", "default");
    final String path = call.getString("path", "");
    final String method = call.getString("method", "GET");
    final String lanOrigin = call.getString("lanOrigin", "");
    final String vpnRoute = call.getString("vpnRoute", "");
    final String peerId = call.getString("peerId", "");
    final String deviceToken = call.getString("deviceToken", "");
    final String vpnTicket = call.getString("vpnTicket", "");
    final String hostPubKeyFp = call.getString("hostPubKeyFp", "");
    final String bodyText = call.getString("body", null);

    if (!isAllowedMobilePath(path)) {
      JSObject denied = new JSObject();
      denied.put("status", 403);
      denied.put("body", "{\"error\":\"应用级通道仅放行 /api/mobile/*\",\"code\":\"APP_VPN_FORBIDDEN_PATH\"}");
      call.resolve(denied);
      return;
    }

    ioPool.execute(() -> {
      Set<HttpURLConnection> bucket = activeConnections.computeIfAbsent(
          consoleId, k -> Collections.newSetFromMap(new ConcurrentHashMap<>()));
      if (lanOrigin != null && !lanOrigin.isEmpty()) {
        HttpURLConnection conn = null;
        try {
          conn = (HttpURLConnection) new URL(lanOrigin.replaceAll("/+$", "") + path).openConnection();
          bucket.add(conn);
          conn.setRequestMethod(method);
          conn.setConnectTimeout(1500);
          conn.setReadTimeout(15000);
          conn.setRequestProperty("x-console-request", "1");
          if (!deviceToken.isEmpty()) conn.setRequestProperty("x-device-token", deviceToken);
          if (bodyText != null && !"GET".equalsIgnoreCase(method)) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            try (OutputStream os = conn.getOutputStream()) {
              os.write(bodyText.getBytes(StandardCharsets.UTF_8));
            }
          }
          int st = conn.getResponseCode();
          if (st != 502) {
            byte[] resp = readAll(st >= 400 ? conn.getErrorStream() : conn.getInputStream());
            JSObject ok = new JSObject();
            ok.put("status", st);
            ok.put("routeState", "p2p");
            ok.put("body", new String(resp, StandardCharsets.UTF_8));
            putResponseHeaders(ok, conn);
            call.resolve(ok);
            return;
          }
        } catch (Exception ignored) {
          // 同网直连不可达时无缝回退官方中转
        } finally {
          if (conn != null) bucket.remove(conn);
        }
      }

      if (vpnRoute == null || vpnRoute.isEmpty() || peerId == null || peerId.isEmpty()) {
        JSObject off = new JSObject();
        off.put("status", 502);
        off.put("routeState", "offline");
        off.put("body", "{\"error\":\"目标电脑离线\",\"code\":\"HOST_OFFLINE\"}");
        call.resolve(off);
        return;
      }

      HttpURLConnection relayConn = null;
      try {
        String relayUrl = vpnRoute.replaceAll("/+$", "") + "/v1/relay/"
            + URLEncoder.encode(peerId, StandardCharsets.UTF_8.name()) + path;
        relayConn = (HttpURLConnection) new URL(relayUrl).openConnection();
        bucket.add(relayConn);
        relayConn.setRequestMethod(method);
        relayConn.setConnectTimeout(4000);
        relayConn.setReadTimeout(20000);
        relayConn.setRequestProperty("x-console-request", "1");
        relayConn.setRequestProperty("x-device-install-id", ensureInstallId());
        if (!deviceToken.isEmpty()) relayConn.setRequestProperty("x-device-token", deviceToken);
        if (!vpnTicket.isEmpty()) relayConn.setRequestProperty("x-vpn-ticket", vpnTicket);
        else if (!hostPubKeyFp.isEmpty()) relayConn.setRequestProperty("x-vpn-peer-fp", hostPubKeyFp);
        if (bodyText != null && !"GET".equalsIgnoreCase(method)) {
          relayConn.setDoOutput(true);
          relayConn.setRequestProperty("Content-Type", "application/json");
          try (OutputStream os = relayConn.getOutputStream()) {
            os.write(bodyText.getBytes(StandardCharsets.UTF_8));
          }
        }
        int st = relayConn.getResponseCode();
        byte[] resp = readAll(st >= 400 ? relayConn.getErrorStream() : relayConn.getInputStream());
        JSObject out = new JSObject();
        out.put("status", st);
        out.put("routeState", st == 502 ? "offline" : "relay");
        out.put("body", new String(resp, StandardCharsets.UTF_8));
        putResponseHeaders(out, relayConn);
        call.resolve(out);
      } catch (Exception e) {
        JSObject off = new JSObject();
        off.put("status", 502);
        off.put("routeState", "offline");
        off.put("body", "{\"error\":\"目标电脑离线\",\"code\":\"HOST_OFFLINE\"}");
        call.resolve(off);
      } finally {
        if (relayConn != null) bucket.remove(relayConn);
      }
    });
  }

  private static void putResponseHeaders(JSObject out, HttpURLConnection conn) {
    JSObject headers = new JSObject();
    String contentType = conn.getHeaderField("Content-Type");
    if (contentType != null && !contentType.isEmpty()) headers.put("content-type", contentType);
    String contentLength = conn.getHeaderField("Content-Length");
    if (contentLength != null && !contentLength.isEmpty()) headers.put("content-length", contentLength);
    out.put("headers", headers);
  }

  @PluginMethod
  public void disconnectPeer(PluginCall call) {
    final String consoleId = call.getString("consoleId", "");
    Set<HttpURLConnection> bucket = activeConnections.remove(consoleId);
    int terminated = 0;
    if (bucket != null) {
      for (HttpURLConnection conn : bucket) {
        terminated++;
        try { conn.disconnect(); } catch (Exception ignored) { /* ignore */ }
      }
      bucket.clear();
    }
    JSObject res = new JSObject();
    res.put("ok", true);
    res.put("terminated", terminated);
    call.resolve(res);
  }

  /**
   * 产物下载：探测同网直连（1.5s 不可达自动切官方 HTTPS 中转），交给系统 DownloadManager 落盘到「下载」。
   * 中转使用长期有效的 x-vpn-peer-fp 而非会过期的 x-vpn-ticket，避免 512KB/s 限速大文件下到一半票据失效。
   */
  @PluginMethod
  public void downloadArtifact(PluginCall call) {
    final String peerId = call.getString("peerId", "");
    final String consoleId = call.getString("consoleId", "");
    final String sessionId = call.getString("sessionId", "");
    final String relPath = call.getString("path", "");
    final String lanOrigin = call.getString("lanOrigin", "");
    final String vpnRoute = call.getString("vpnRoute", "");
    final String hostPubKeyFp = call.getString("hostPubKeyFp", "");
    final String vpnTicket = call.getString("vpnTicket", "");
    final String rawName = call.getString("name", "download");
    final String fileName = (rawName == null || rawName.isEmpty() ? "download" : rawName)
        .replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_");

    if (!peerId.matches("^[a-z0-9_]{6,64}$") || sessionId.isEmpty()
        || sessionId.matches(".*[/\\\\?#\\p{Cntrl}].*") || relPath.isEmpty()
        || relPath.startsWith("/") || relPath.contains("..") || relPath.contains("\\")
        || relPath.contains("\0") || relPath.contains("\r") || relPath.contains("\n")) {
      call.reject("AUTOLOOP_DOWNLOAD_INVALID_URL", "下载参数不合法");
      return;
    }
    final String token = AutoLoopSecureStorage.readTokenForConsole(getContext(), consoleId);
    if (token == null || token.isEmpty()) {
      call.reject("AUTOLOOP_DOWNLOAD_NO_TOKEN", "设备凭据不可用，请重新绑定后再下载");
      return;
    }
    final String targetPath;
    try {
      targetPath = "/api/mobile/sessions/"
          + URLEncoder.encode(sessionId, StandardCharsets.UTF_8.name()).replace("+", "%20")
          + "/download?path=" + URLEncoder.encode(relPath, StandardCharsets.UTF_8.name());
    } catch (Exception e) {
      call.reject("AUTOLOOP_DOWNLOAD_INVALID_URL", "下载参数编码失败");
      return;
    }
    if (!isAllowedMobilePath(targetPath)) {
      call.reject("AUTOLOOP_DOWNLOAD_INVALID_URL", "下载路径不合法");
      return;
    }

    ioPool.execute(() -> {
      try {
        boolean useLan = false;
        if (!lanOrigin.isEmpty()) {
          try {
            if (isPrivateIpv4Literal(new URL(lanOrigin).getHost())) {
              HttpURLConnection probe = null;
              try {
                probe = (HttpURLConnection) new URL(lanOrigin.replaceAll("/+$", "") + targetPath).openConnection();
                probe.setRequestMethod("GET");
                probe.setRequestProperty("Range", "bytes=0-0");
                probe.setRequestProperty("x-console-request", "1");
                probe.setRequestProperty("x-device-token", token);
                probe.setConnectTimeout(1500);
                probe.setReadTimeout(3000);
                int st = probe.getResponseCode();
                useLan = st >= 200 && st < 300;
              } catch (Exception ignored) {
                useLan = false;
              } finally {
                if (probe != null) probe.disconnect();
              }
            }
          } catch (Exception ignored) {
            useLan = false;
          }
        }

        DownloadManager.Request request;
        if (useLan) {
          request = new DownloadManager.Request(Uri.parse(lanOrigin.replaceAll("/+$", "") + targetPath));
          request.addRequestHeader("x-device-token", token);
          request.addRequestHeader("x-console-request", "1");
        } else {
          if (!vpnRoute.startsWith("https://") || (hostPubKeyFp.isEmpty() && vpnTicket.isEmpty())) {
            call.reject("AUTOLOOP_DOWNLOAD_INVALID_URL", "当前网络无法直连控制台，且缺少可用的中转通道");
            return;
          }
          String relayUrl = vpnRoute.replaceAll("/+$", "") + "/v1/relay/"
              + URLEncoder.encode(peerId, StandardCharsets.UTF_8.name()) + targetPath;
          request = new DownloadManager.Request(Uri.parse(relayUrl));
          request.addRequestHeader("x-device-token", token);
          request.addRequestHeader("x-console-request", "1");
          request.addRequestHeader("x-device-install-id", ensureInstallId());
          if (!hostPubKeyFp.isEmpty()) request.addRequestHeader("x-vpn-peer-fp", hostPubKeyFp);
          else request.addRequestHeader("x-vpn-ticket", vpnTicket);
        }
        request.setTitle(fileName);
        request.setDescription("正在下载 " + fileName);
        request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
        DownloadManager manager =
            (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
        long id = manager.enqueue(request);
        JSObject out = new JSObject();
        out.put("started", true);
        out.put("id", id);
        call.resolve(out);
      } catch (Exception e) {
        call.reject("AUTOLOOP_DOWNLOAD_FAILED", "下载任务创建失败，请重试");
      }
    });
  }
}
