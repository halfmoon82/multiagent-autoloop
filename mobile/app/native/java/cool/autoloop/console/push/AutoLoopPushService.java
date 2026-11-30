package cool.autoloop.console.push;

import com.huawei.hms.push.HmsMessageService;

/** HMS token 刷新回调：转交 AutoLoopPush，由 H5 向全部已绑定控制台重传。通知栏展示与点击拉起由 HMS 按载荷 click_action 处理。 */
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
}
