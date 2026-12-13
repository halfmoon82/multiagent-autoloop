import Foundation
import UserNotifications

func emit(_ permission: String, _ raw: String, alert: String = "unknown", sound: String = "unknown") -> Never {
    var obj: [String: String] = [
        "permission": permission,
        "authorizationStatus": raw,
        "alertSetting": alert,
        "soundSetting": sound,
    ]
    if let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty {
        obj["bundleIdentifier"] = bundleId
    }
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
       let payload = String(data: data, encoding: .utf8) {
        print(payload)
    } else {
        print("{\"permission\":\"\(permission)\",\"authorizationStatus\":\"\(raw)\",\"alertSetting\":\"\(alert)\",\"soundSetting\":\"\(sound)\"}")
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
        // 首次未决态与「探针读不到」分开：按既有未授权口径引导首次授权，不弹额外授权请求。
        resolved = ("denied", "notDetermined", alert, sound)
    @unknown default:
        resolved = ("unknown", "unknown", alert, sound)
    }
    semaphore.signal()
}

_ = semaphore.wait(timeout: .now() + .seconds(3))
emit(resolved.0, resolved.1, alert: resolved.2, sound: resolved.3)
