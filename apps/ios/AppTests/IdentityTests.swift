import Foundation
import Testing
import ZerosCore

struct IdentityTests {
    @Test func installedAppIncludesGRDBAcknowledgement() throws {
        let url = try #require(Bundle.main.url(forResource: "Acknowledgements", withExtension: "txt"))
        let notice = try String(contentsOf: url, encoding: .utf8)
        #expect(notice.contains("GRDB.swift"))
        #expect(notice.contains("Gwendal Roué"))
        #expect(notice.contains("THE SOFTWARE IS PROVIDED"))
    }

    @Test func installedAlphaBundleMatchesItsReleaseChannel() {
        #expect(Bundle.main.bundleIdentifier == AppChannel.alpha.rawValue)
        #expect(Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String == AppChannel.alpha.displayName)
    }
}
