package cool.autoloop.console.push;

import android.content.Context;

import com.huawei.agconnect.config.AGConnectServicesConfig;
import com.huawei.hms.aaid.HmsInstanceId;

/**
 * 取 HMS push token。appId 来自构建期注入的 agconnect-services.json（不入库）；缺省或失败返回 null，
 * 由调用方回报 NO_CREDENTIALS / INIT_FAILED。必须在后台线程调用（getToken 是阻塞调用）。
 */
final class HmsTokenFetcher {
  private HmsTokenFetcher() {}

  static boolean hasCredentials(Context context) {
    try {
      String appId = AGConnectServicesConfig.fromContext(context).getString("client/app_id");
      return appId != null && !appId.isEmpty();
    } catch (Throwable t) {
      return false;
    }
  }

  static String fetch(Context context) {
    try {
      if (!hasCredentials(context)) return null;
      String appId = AGConnectServicesConfig.fromContext(context).getString("client/app_id");
      String token = HmsInstanceId.getInstance(context).getToken(appId, "HCM");
      return token == null || token.isEmpty() ? null : token;
    } catch (Throwable t) {
      return null;
    }
  }
}
