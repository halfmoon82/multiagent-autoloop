import Foundation
import LocalAuthentication

let context = LAContext()
let policy = LAPolicy.deviceOwnerAuthentication
guard context.canEvaluatePolicy(policy, error: nil) else { exit(2) }
context.evaluatePolicy(policy, localizedReason: "解锁 NoMoTo 并打开已绑定的控制台") { success, _ in
    exit(success ? 0 : 1)
}
RunLoop.main.run()
exit(2)
