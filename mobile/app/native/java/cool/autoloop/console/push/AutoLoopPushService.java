package cool.autoloop.console.push;

import com.huawei.hms.push.HmsMessageService;
import com.huawei.hms.push.RemoteMessage;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

import cool.autoloop.console.notify.AppVisibility;
import cool.autoloop.console.notify.NotifyChannels;

/**
 * HMS 消息服务：token 刷新回调转交 AutoLoopPush，由 H5 向全部已绑定控制台重传。
 * 通知展示两路（2026-12-01 决策 decision-remove-keepalive-20261201，常驻保活移除后推送为唯一通道）：
 * - App 存活（进程在前台）：onMessageReceived 收到 data 载荷，自发本地通知——待办带 RemoteInput
 *   锁屏直复（复用 NotifyReplyReceiver），与 H5 转发路径共用持久化去重键，同一事项只发一次；
 * - App 被杀/后台：HMS 按载荷 notification + click_action 直接展示系统通知（无应用内直复）。
 */
public class AutoLoopPushService extends HmsMessageService {
  @Override
  public void onNewToken(String token) {
    super.onNewToken(token);
    AutoLoopPush.onToken(token);
  }

  @Override
  public void onTokenError(Exception exception) {
    super.onTokenError(exception);
    AutoLoopPush.emitStatus(false, "INIT_FAILED");
  }

  @Override
  public void onMessageReceived(RemoteMessage message) {
    super.onMessageReceived(message);
    if (message == null) return;
    // Push Kit data 消息：服务端 message.data 整段 JSON 即 getData() 返回串（getData() 是 String 不是 Map）。
    String raw = message.getData();
    if (raw == null || raw.isEmpty()) return;
    try {
      JSONObject payload = new JSONObject(raw);
      String kind = payload.optString("kind", "");
      String key = payload.optString("key", "");
      if (key.isEmpty()) return;
      JSONObject route = payload.optJSONObject("route");
      // 正在看该会话详情：会话回复与待我允许都视为已读，不再打扰（与 H5 侧口径一致）。
      if ("session-reply".equals(kind) || "permission-request".equals(kind)) {
        String sessionId = route != null ? route.optString("sessionId", "") : "";
        if (!AppVisibility.shouldPushSession(sessionId)) {
          NotifyChannels.claimPersistent(this, key); // 记为已读，离开后不补发
          return;
        }
      }
      if (!NotifyChannels.claimPersistent(this, key)) return; // 与 H5 转发共用去重：同一事项只发一次
      NotifyChannels.postDescriptor(this, descriptor(payload, kind, route), channelFor(kind));
    } catch (Exception ignored) { /* 载荷非法则不发通知，系统通知路径不受影响 */ }
  }

  private static String optText(JSONObject obj, String key, String fallback) {
    return obj == null || obj.isNull(key) ? fallback : obj.optString(key, fallback);
  }

  /** data 载荷 → 本地通知描述符：id 与 H5 契约同形（直复撤销按 "todo:"+cardId 定位）。 */
  private static JSONObject descriptor(JSONObject payload, String kind, JSONObject route) throws Exception {
    JSONObject click = new JSONObject();
    if (route != null) {
      for (String field : new String[]{"page", "cardId", "sessionId", "permissionId", "runId", "nodeId"}) {
        if (route.has(field) && !route.isNull(field)) click.put(field, route.opt(field));
      }
    }
    String cardId = optText(click, "cardId", "");
    String sessionId = optText(click, "sessionId", "");
    String id = "todo".equals(kind) && !cardId.isEmpty() ? "todo:" + cardId
        : "session-reply".equals(kind) && !sessionId.isEmpty() ? "session-reply:" + sessionId
        : "permission-request".equals(kind) && !sessionId.isEmpty() ? "permission-request:" + sessionId
        : optText(payload, "key", "notify");
    String body = optText(payload, "body", "");
    String shortBody = optText(payload, "shortBody", body);
    String longBody = optText(payload, "longBody", body);
    JSONObject descriptor = new JSONObject();
    descriptor.put("id", id)
        .put("key", optText(payload, "key", ""))
        .put("kind", kind)
        .put("title", optText(payload, "title", "Autoloop 通知"))
        .put("subtitle", optText(payload, "subtitle", ""))
        .put("body", body)
        .put("shortBody", shortBody)
        .put("longBody", longBody)
        .put("consoleOrigin", optText(payload, "consoleOrigin", ""))
        .put("consoleId", optText(payload, "consoleId", ""))
        .put("click", click);
    // 待办在存活场景保留文字直复（推送载荷不带选项，选项按钮仅 H5 转发路径有）。
    if ("todo".equals(kind)) {
      descriptor.put("reply", new JSONObject().put("choices", new org.json.JSONArray()).put("allowText", true));
    }
    return descriptor;
  }

  /**
   * 推送通知 tag：与服务端 src/push-dispatch.mjs notifyTag 同算法（测试锁定）——
   * kind + ":" + 来源摘要 + SHA-256(UTF-8 id) 前 8 字节小写 hex；id 为空时只用 kind。
   * origin 由 JS 侧传入已规范化的 new URL(..).origin；为空时省略来源摘要。App 按它撤销已读/已处理的系统推送通知。
   */
  public static String notifyTag(String kind, String id, String origin) {
    String k = kind == null || kind.isEmpty() ? "autoloop" : kind;
    if (id == null || id.isEmpty()) return k.length() > 40 ? k.substring(0, 40) : k;
    String hex = hexDigest(id, 8);
    if (hex.isEmpty()) return k;
    String suffix = sourceDigest(origin) + hex;
    int max = 40 - 1 - suffix.length();
    return (k.length() > max ? k.substring(0, max) : k) + ":" + suffix;
  }

  /** 来源控制台摘要：SHA-256(UTF-8 origin) 前 2 字节小写 hex；origin 为空返回空串（多控制台只清理当前那台）。 */
  public static String sourceDigest(String origin) {
    if (origin == null || origin.isEmpty()) return "";
    StringBuilder hex = new StringBuilder();
    try {
      byte[] hash = MessageDigest.getInstance("SHA-256").digest(origin.getBytes(StandardCharsets.UTF_8));
      for (int i = 0; i < 2; i++) hex.append(String.format("%02x", hash[i]));
    } catch (Exception e) {
      return "";
    }
    return hex.toString();
  }

  private static String hexDigest(String value, int bytes) {
    try {
      byte[] hash = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
      StringBuilder hex = new StringBuilder();
      for (int i = 0; i < bytes; i++) hex.append(String.format("%02x", hash[i]));
      return hex.toString();
    } catch (Exception e) {
      return "";
    }
  }

  /** kind → 通知渠道：待我允许归入会话渠道（高重要度、无直复动作）。 */
  private static String channelFor(String kind) {
    if ("todo".equals(kind)) return NotifyChannels.CHANNEL_TODO;
    if ("session-reply".equals(kind) || "permission-request".equals(kind)) return NotifyChannels.CHANNEL_SESSION;
    return NotifyChannels.CHANNEL_NODE_DONE;
  }
}
