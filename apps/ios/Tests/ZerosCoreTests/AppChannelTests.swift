import Testing
import ZerosCore

struct AppChannelTests {
    @Test func releaseChannelsHaveDistinctIdentities() {
        #expect(AppChannel(rawValue: "build.zeros.ios")?.displayName == "Zeros")
        #expect(AppChannel(rawValue: "build.zeros.ios.alpha")?.displayName == "Zeros Alpha")
    }

    @Test func unknownBundleDoesNotSelectAChannel() {
        #expect(AppChannel(rawValue: "build.zeros.ios.other") == nil)
    }
}
