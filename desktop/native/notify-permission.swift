import Foundation
import UserNotifications

func jsonEscape(_ value: String) -> String {
    value
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
}

func emit(
    _ permission: String,
    _ raw: String,
    alert: String = "unknown",
    sound: String = "unknown",
    bundleIdentifier: String? = Bundle.main.bundleIdentifier
) -> Never {
    let bundleField = bundleIdentifier.map { ",\"bundleIdentifier\":\"\(jsonEscape($0))\"" } ?? ""
    let payload = "{\"permission\":\"\(jsonEscape(permission))\",\"authorizationStatus\":\"\(jsonEscape(raw))\",\"alertSetting\":\"\(jsonEscape(alert))\",\"soundSetting\":\"\(jsonEscape(sound))\"\(bundleField)}"
    print(payload)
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

// UNUserNotificationCenter.current() raises NSInternalInconsistencyException when launched outside a valid .app bundle.
guard Bundle.main.bundleIdentifier != nil else {
    emit("unknown", "noBundleIdentifier")
}

let semaphore = DispatchSemaphore(value: 0)
var resolved: (String, String, String, String) = ("unknown", "timeout", "unknown", "unknown")

UNUserNotificationCenter.current().getNotificationSettings { settings in
    let alert = settingName(settings.alertSetting)
    let sound = settingName(settings.soundSetting)
    switch settings.authorizationStatus {
    case .authorized:
        resolved = ("granted", "authorized", alert, sound)
    case .provisional:
        resolved = ("granted", "provisional", alert, sound)
    case .ephemeral:
        resolved = ("granted", "ephemeral", alert, sound)
    case .denied:
        resolved = ("denied", "denied", alert, sound)
    case .notDetermined:
        // 尚未完成首次授权：与探针读不到 (unknown) 区分，按未授权口径引导到系统通知设置，不主动弹授权框。
        resolved = ("denied", "notDetermined", alert, sound)
    @unknown default:
        resolved = ("unknown", "unknown", alert, sound)
    }
    semaphore.signal()
}

_ = semaphore.wait(timeout: .now() + .seconds(3))
emit(resolved.0, resolved.1, alert: resolved.2, sound: resolved.3)
