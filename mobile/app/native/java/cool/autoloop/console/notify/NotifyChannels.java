package cool.autoloop.console.notify;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;

import androidx.core.app.NotificationCompat;
import androidx.core.app.RemoteInput;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

import cool.autoloop.console.R;

/**
 * 通知渠道、桌面角标与去重状态的集中持有者。
 * 2026-12-01 决策（decision-remove-keepalive-20261201 / issue #451）：常驻保活前台服务与
 * 「NoMoTo 在线」常驻通知移除，通知收敛华为系统推送；存活场景本地通知由 H5 转发与
 * AutoLoopPushService.onMessageReceived 两路复用本类的描述符通知与持久化去重。
 * 桌面角标（#450）走华为官方 ContentResolver.call 角标接口（需 CHANGE_BADGE 权限），数量 = 开放待办 + 未决权限，处理后清零。
 * 纯 AndroidX/Capacitor 依赖，不引入第三方推送或角标库。
 */
public final class NotifyChannels {
  public static final String CHANNEL_TODO = "autoloop_todo";
  public static final String CHANNEL_NODE_DONE = "autoloop_node_done";
  public static final String CHANNEL_SESSION = "autoloop_session";
  static final String EXTRA_ROUTE_PAGE = "autoloop_route_page";
  static final String EXTRA_ROUTE_SESSION = "autoloop_route_session";
  static final String EXTRA_ROUTE_CARD = "autoloop_route_card";

  // RemoteInput 直复契约（原 ForegroundService 常量，保活移除后由本类持有）：
  // 选项按钮把 label 放进 EXTRA_REPLY_TEXT，文字输入走 KEY_TEXT_REPLY 的 RemoteInput 结果。
  static final String ACTION_REPLY = "cool.autoloop.console.notify.REPLY";
  static final String EXTRA_CARD_ID = "cardId";
  static final String EXTRA_REPLY_TEXT = "replyText";
  static final String KEY_TEXT_REPLY = "autoloop_direct_reply";

  // 直复上下文：JS 桥 setReplyContext 下发的设备令牌与控制台基址，供 NotifyReplyReceiver 回写答案。
  static final String KEY_DEVICE_TOKEN = "deviceToken";
  static final String KEY_BASE_URL = "baseUrl";

  private static final String PREF_CLAIMED = "claimed_keys";
  private static final int CLAIMED_MAX = 500;
  static final String PREFS = "autoloop_notify";

  // 华为桌面角标官方接口（#463 / PR #464 审阅 P1 返工）：《桌面角标开发指导书》规定的第三方
  // 接口是 ContentResolver.call 到华为桌面 provider（ShortcutBadger HuaweiHomeBadger 同款）；
  // 「CHANGE_BADGE」只是权限名（manifest 已声明），华为不存在任何官方角标广播 action，
  // 此前把权限名当广播 action 的写法被 EMUI 桌面直接忽略，数字角标从未发出。
  private static final String HUAWEI_BADGE_URI = "content://com.huawei.android.launcher.settings/badge/";
  private static final String HUAWEI_BADGE_METHOD = "change_badge";

  private NotifyChannels() {}

  static NotificationManager manager(Context ctx) {
    return (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
  }

  static void createAll(Context ctx) {
    if (Build.VERSION.SDK_INT < 26) return;
    NotificationManager nm = manager(ctx);
    create(nm, CHANNEL_TODO, "待我决策", NotificationManager.IMPORTANCE_HIGH);
    create(nm, CHANNEL_NODE_DONE, "节点完成", NotificationManager.IMPORTANCE_DEFAULT);
    create(nm, CHANNEL_SESSION, "会话新回复", NotificationManager.IMPORTANCE_HIGH);
  }

  private static void create(NotificationManager nm, String id, String name, int importance) {
    if (nm.getNotificationChannel(id) == null) {
      nm.createNotificationChannel(new NotificationChannel(id, name, importance));
    }
  }

  /**
   * 持久化去重：同一事项只通知一次，进程重启后也不重复刷屏。
   * H5 转发与 onMessageReceived 两条存活路径共用同一 kind:id:revision 键，同事项只发一次。
   * 返回 true 表示首次声明；集合有上限，超出时丢弃最旧的一半以外的记录。
   */
  public static synchronized boolean claimPersistent(Context ctx, String key) {
    if (key == null || key.isEmpty()) return false;
    SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    Set<String> claimed = new HashSet<>(sp.getStringSet(PREF_CLAIMED, new HashSet<>()));
    if (claimed.contains(key)) return false;
    if (claimed.size() >= CLAIMED_MAX) {
      java.util.Iterator<String> it = claimed.iterator();
      for (int i = 0; i < CLAIMED_MAX / 2 && it.hasNext(); i++) { it.next(); it.remove(); }
    }
    claimed.add(key);
    sp.edit().putStringSet(PREF_CLAIMED, claimed).apply();
    return true;
  }

  /** 点击通知：拉起 App 并带上路由（页面/会话/卡片），由插件回拨给 H5 定位。 */
  static android.app.PendingIntent openApp(Context ctx, String page, String sessionId, String cardId, JSONObject descriptor) {
    Intent launch = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
    if (launch == null) launch = new Intent();
    launch.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    String origin = descriptor.optString("consoleOrigin", "");
    if (!origin.isEmpty()) {
      JSONObject route = new JSONObject();
      try { route.put("consoleOrigin", origin); route.put("consoleId", descriptor.optString("consoleId", "")); route.put("route", descriptor.optJSONObject("click")); }
      catch (org.json.JSONException ignored) { return null; }
      launch.putExtra("data", route.toString());
    } else {
      launch.putExtra(EXTRA_ROUTE_PAGE, page);
      launch.putExtra(EXTRA_ROUTE_SESSION, sessionId);
      launch.putExtra(EXTRA_ROUTE_CARD, cardId);
    }
    int code = (origin + ":" + descriptor.optString("consoleId", "") + ":" + (descriptor.optJSONObject("click") == null ? "" : descriptor.optJSONObject("click").toString())).hashCode();
    return android.app.PendingIntent.getActivity(ctx, code, launch,
        android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
  }

  /**
   * 桌面角标（#450）：数量 = 开放待办 + 未决权限（由 H5/推送侧算好传入），处理后传 0 清零。
   * 华为桌面不读通知 number，必须走官方 ContentResolver.call 角标接口；数量同时持久化供诊断。
   * extras 参数名（package/class/badgenumber）与官方文档一致；目标由 provider authority
   * （com.huawei.android.launcher.settings）限定到华为桌面，无需也无法再 setPackage。
   */
  static void setBadge(Context ctx, int count) {
    int safe = Math.max(0, count);
    SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    sp.edit().putInt("badge", safe).apply();
    Bundle extra = new Bundle();
    extra.putString("package", ctx.getPackageName());
    extra.putString("class", ctx.getPackageName() + ".MainActivity");
    extra.putInt("badgenumber", safe);
    try {
      ctx.getContentResolver().call(Uri.parse(HUAWEI_BADGE_URI), HUAWEI_BADGE_METHOD, null, extra);
    } catch (RuntimeException e) {
      // 非华为桌面/旧 EMUI 无该 provider（Unknown authority）：角标静默降级，不影响通知主流程。
    }
  }

  static int getBadge(Context ctx) {
    return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getInt("badge", 0);
  }

  /** 待办通知的固定 id：直复回执撤销与直复失败改文案都按它定位同一条通知。 */
  static int todoNotificationId(String cardId) {
    return ("todo:" + cardId).hashCode();
  }

  private static String optText(JSONObject obj, String key, String fallback) {
    return obj == null || obj.isNull(key) ? fallback : obj.optString(key, fallback);
  }

  /** 由 JS descriptor 构建并发布一条系统通知；待办带选项按钮 + 文字输入的 RemoteInput 直复。 */
  public static void postDescriptor(Context ctx, JSONObject descriptor, String kind) {
    boolean todo = CHANNEL_TODO.equals(kind);
    boolean session = CHANNEL_SESSION.equals(kind);
    String channel = todo ? CHANNEL_TODO : session ? CHANNEL_SESSION : CHANNEL_NODE_DONE;
    String id = optText(descriptor, "id", "notify");
    JSONObject click = descriptor.optJSONObject("click");
    String page = optText(click, "page", "");
    String sessionId = optText(click, "sessionId", "");
    String cardId = click != null && click.has("cardId") && !click.isNull("cardId") ? String.valueOf(click.opt("cardId")) : "";

    String title = optText(descriptor, "title", "Autoloop 通知");
    String fallbackBody = optText(descriptor, "body", "");
    String shortBody = optText(descriptor, "shortBody", "");
    String contentText = !shortBody.isEmpty() ? shortBody : fallbackBody;
    String longBody = optText(descriptor, "longBody", "");
    String bigText = !longBody.isEmpty() ? longBody : contentText;
    String subtitle = optText(descriptor, "subtitle", "");

    NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, channel)
        .setSmallIcon(R.drawable.ic_stat_autoloop)
        .setContentIntent(openApp(ctx, page, sessionId, cardId, descriptor))
        .setContentTitle(title)
        .setContentText(contentText)
        .setStyle(new NotificationCompat.BigTextStyle()
            .setBigContentTitle(title)
            .bigText(bigText))
        .setAutoCancel(!todo); // 节点完成/会话/待允许点开即撤销；待办保留到直复处理
    if (!subtitle.isEmpty()) b.setSubText(subtitle);

    if (todo) addReplyActions(ctx, b, descriptor);

    NotificationManager nm = manager(ctx);
    if (nm != null) nm.notify(id.hashCode(), b.build());
  }

  /** 直复动作：每个选项一个按钮，外加一个文字输入；都带 RemoteInput 回写答案路由。 */
  private static void addReplyActions(Context ctx, NotificationCompat.Builder builder, JSONObject descriptor) {
    String cardId = descriptor.optString("id", "").replaceFirst("^todo:", "");
    JSONObject reply = descriptor.optJSONObject("reply");
    JSONArray choices = reply != null ? reply.optJSONArray("choices") : null;
    String[] choiceLabels = new String[choices == null ? 0 : choices.length()];

    if (choices != null) {
      for (int i = 0; i < choices.length(); i++) {
        JSONObject choice = choices.optJSONObject(i);
        String label = choice != null ? choice.optString("label", choice.optString("id", "")) : String.valueOf(choices.opt(i));
        choiceLabels[i] = label;
        if (label.isEmpty()) continue;
        Intent choiceIntent = replyIntent(ctx, cardId);
        choiceIntent.putExtra(EXTRA_REPLY_TEXT, label);
        int requestCode = cardId.hashCode() + i + 1;
        builder.addAction(new NotificationCompat.Action.Builder(
            android.R.drawable.ic_menu_send, label,
            android.app.PendingIntent.getBroadcast(ctx, requestCode, choiceIntent,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE)).build());
      }
    }

    // 文字回复：RemoteInput 作为结果键，选项作为建议回复一并下发（选项按钮 + 文字）。
    RemoteInput remoteInput = new RemoteInput.Builder(KEY_TEXT_REPLY)
        .setLabel("输入回复")
        .setChoices(choiceLabels)
        .build();
    Intent textIntent = replyIntent(ctx, cardId);
    int textCode = cardId.hashCode() + 97;
    android.app.PendingIntent textPi = android.app.PendingIntent.getBroadcast(ctx, textCode, textIntent,
        android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
    builder.addAction(new NotificationCompat.Action.Builder(
        android.R.drawable.ic_menu_edit, "文字回复", textPi).addRemoteInput(remoteInput).build());
  }

  private static Intent replyIntent(Context ctx, String cardId) {
    return new Intent(ctx, NotifyReplyReceiver.class)
        .setAction(ACTION_REPLY)
        .putExtra(EXTRA_CARD_ID, cardId);
  }

  /** 直复失败：保留同一条通知并改为「直复失败，请重试」，不撤销、不丢草稿入口。 */
  static void postReplyFailure(Context ctx, String cardId) {
    NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL_TODO)
        .setSmallIcon(R.drawable.ic_stat_autoloop)
        .setContentTitle("直复失败，请重试")
        .setContentText("回复未送达，请重新选择或输入")
        .setAutoCancel(false);
    NotificationManager nm = manager(ctx);
    if (nm != null) nm.notify(todoNotificationId(cardId), b.build());
  }
}
