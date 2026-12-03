import Foundation
import Testing
import ZerosCore

struct IdentityTests {
    @Test func installedAlphaBundleMatchesItsReleaseChannel() {
        #expect(Bundle.main.bundleIdentifier == AppChannel.alpha.rawValue)
        #expect(Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String == AppChannel.alpha.displayName)
    }
}
