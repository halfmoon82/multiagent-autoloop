import Foundation
import UserNotifications

func emit(
    _ permission: String,
    _ raw: String,
    alert: String = "unknown",
    sound: String = "unknown",
    alertStyle: String = "unknown",
    bundleIdentifier: String? = Bundle.main.bundleIdentifier
) -> Never {
    var payload: [String: String] = [
        "permission": permission,
        "authorizationStatus": raw,
        "alertSetting": alert,
        "soundSetting": sound,
        "alertStyle": alertStyle,
    ]
    if let bundleIdentifier, !bundleIdentifier.isEmpty {
        payload["bundleIdentifier"] = bundleIdentifier
    }
    if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    } else {
        print("{\"permission\":\"\(permission)\",\"authorizationStatus\":\"\(raw)\",\"alertSetting\":\"\(alert)\",\"soundSetting\":\"\(sound)\",\"alertStyle\":\"\(alertStyle)\"}")
    }
    fflush(stdout)
    exit(0)
}

func settingName(_ setting: UNNotificationSetting) -> String {
    switch setting {
    case .enabled: return "enabled"
    case .disabled: return "disabled"
    case .notSupported: return "notSupported"
    @unknown default: return "unknown"
    }
}

func alertStyleName(_ style: UNAlertStyle) -> String {
    switch style {
    case .none: return "none"
    case .banner: return "banner"
    case .alert: return "alert"
    @unknown default: return "unknown"
    }
}

// UNUserNotificationCenter.current() raises NSInternalInconsistencyException when launched outside a valid .app bundle.
guard Bundle.main.bundleIdentifier != nil else {
    emit("unknown", "noBundleIdentifier")
}

let semaphore = DispatchSemaphore(value: 0)
var resolved: (String, String, String, String, String) = ("unknown", "timeout", "unknown", "unknown", "unknown")

UNUserNotificationCenter.current().getNotificationSettings { settings in
    let alert = settingName(settings.alertSetting)
    let sound = settingName(settings.soundSetting)
    let style = alertStyleName(settings.alertStyle)
    switch settings.authorizationStatus {
    case .authorized:
        resolved = ("granted", "authorized", alert, sound, style)
    case .provisional:
        resolved = ("granted", "provisional", alert, sound, style)
    case .ephemeral:
        resolved = ("granted", "ephemeral", alert, sound, style)
    case .denied:
        resolved = ("denied", "denied", alert, sound, style)
    case .notDetermined:
        // 首次尚未向系统授权与「读不到权限」区分开：沿用既有三态未授权口径引导首次开启。
        resolved = ("denied", "notDetermined", alert, sound, style)
    @unknown default:
        resolved = ("unknown", "unknown", alert, sound, style)
    }
    semaphore.signal()
}

_ = semaphore.wait(timeout: .now() + .seconds(3))
emit(resolved.0, resolved.1, alert: resolved.2, sound: resolved.3, alertStyle: resolved.4)
