import SwiftUI
import ZerosCore

@main
struct ZerosApp: App {
    var body: some Scene {
        WindowGroup {
            Text(AppChannel(rawValue: Bundle.main.bundleIdentifier ?? "")?.displayName ?? "Zeros")
                .font(.largeTitle.bold())
                .accessibilityAddTraits(.isHeader)
        }
    }
}
