import XCTest
import ZerosCore

final class AppChannelTests: XCTestCase {
    func testReleaseChannelsHaveDistinctIdentities() {
        XCTAssertEqual(AppChannel(rawValue: "build.zeros.ios")?.displayName, "Zeros")
        XCTAssertEqual(AppChannel(rawValue: "build.zeros.ios.alpha")?.displayName, "Zeros Alpha")
    }

    func testUnknownBundleDoesNotSelectAChannel() {
        XCTAssertNil(AppChannel(rawValue: "build.zeros.ios.other"))
    }
}
