import XCTest
import ZerosCore

final class IdentityTests: XCTestCase {
    func testInstalledAlphaBundleMatchesItsReleaseChannel() {
        XCTAssertEqual(Bundle.main.bundleIdentifier, AppChannel.alpha.rawValue)
        XCTAssertEqual(Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String,
                       AppChannel.alpha.displayName)
    }
}
