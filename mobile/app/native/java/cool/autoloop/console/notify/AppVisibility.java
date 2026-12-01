package cool.autoloop.console.notify;

/**
 * App 前后台与「当前所在会话详情」的进程内标记，供推送存活链路（onMessageReceived）与 H5 判断
 * 会话新回复/待我允许是否需要推送：仅 App 在后台、或前台但不在该会话详情页时才推送。
 */
public final class AppVisibility {
  private static volatile boolean foreground = false;
  private static volatile String activeSessionId = "";

  private AppVisibility() {}

  static void setForeground(boolean value) { foreground = value; }

  static boolean isForeground() { return foreground; }

  static void setActiveSession(String id) { activeSessionId = id == null ? "" : id; }

  /** 会话 sessionId 的新回复是否应当推送系统通知。 */
  public static boolean shouldPushSession(String sessionId) {
    if (!foreground) return true;
    return activeSessionId.isEmpty() || !activeSessionId.equals(sessionId);
  }
}
