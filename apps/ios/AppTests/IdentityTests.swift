import Foundation
import Testing
import ZerosCore

struct IdentityTests {
    @Test func onDeviceDictationOnlyDeclaresMicrophoneAccess() {
        #expect(Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil)
        #expect(Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") == nil)
    }

    @Test func marketingVersionIsThreeNumericSemVerComponents() throws {
        let version = try #require(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)
        let semver = try Regex(#"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"#)
        #expect(version.wholeMatch(of: semver) != nil)
    }

    @Test func alphaHasPublicClientIDButNoRegisteredAuthScheme() {
        let info = Bundle.main.infoDictionary
        #expect((info?["ZerosWorkOSClientID"] as? String)?.hasPrefix("client_") == true)
        let schemes = (info?["CFBundleURLTypes"] as? [[String: Any]])?.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
        #expect(AppChannel.alpha.createScheme == "zeros-alpha")
        #expect(schemes == [AppChannel.alpha.rawValue, AppChannel.alpha.createScheme])
    }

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

    @Test func installedAppHasDistributionMetadata() {
        #expect(Bundle.main.object(forInfoDictionaryKey: "ITSAppUsesNonExemptEncryption") as? Bool == false)
        let icons = Bundle.main.object(forInfoDictionaryKey: "CFBundleIcons") as? [String: Any]
        let primary = icons?["CFBundlePrimaryIcon"] as? [String: Any]
        #expect(primary?["CFBundleIconName"] as? String == "AppIconAlpha")
    }

    @Test func installedAppSupportsOnlyIPhoneWithDefaultOrientations() throws {
        let info = try #require(Bundle.main.infoDictionary)
        #expect(info["UIDeviceFamily"] as? [Int] == [1])
        let orientations = try #require(
            (info["UISupportedInterfaceOrientations~iphone"] ?? info["UISupportedInterfaceOrientations"]) as? [String]
        )
        #expect(Set(orientations) == [
            "UIInterfaceOrientationPortrait",
            "UIInterfaceOrientationLandscapeLeft",
            "UIInterfaceOrientationLandscapeRight",
        ])
    }
}
