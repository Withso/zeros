import Foundation
import Testing
import UIKit
import ZerosCore
@testable import Zeros

/// The icons beside repository names: whose they are, when they are read, and what a launch without a network shows.
@MainActor struct RepositoryIconsTests {
    private let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "org")
    private let journal = GRDBChatCache.inMemory()
    private let clock = IconClock()
    private nonisolated static let png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFUlEQVR42mP4XxW5YfJTBiB26fwPADcvB+9mZ8Q6AAAAAElFTkSuQmCC"
    private let picture = RepositoryPicture(Data(base64Encoded: png)!)!

    private func launch(_ server: IconServer) -> RepositoryIcons {
        RepositoryIcons(owner: owner, transport: server, copy: SavedCopy(journal: journal, owner: owner),
                        now: { [clock] in clock.now })
    }

    @Test func theServersListKeepsWhatThisVersionCanShow() throws {
        let url = "data:image/png;base64," + Self.png
        let icons = try JSONDecoder().decode(RepositoryIconList.self, from: Data("""
            {"canEdit": true, "icons": [
              {"repository": "Example/Project", "icon": {"kind": "upload", "dataUrl": "\(url)"}},
              {"repository": "example/broken", "icon": {"kind": "upload", "dataUrl": "data:image/png;base64,AAAA"}},
              {"repository": "example/notes", "icon": {"kind": "lucide", "value": "rocket"}},
              {"repository": "example/fun", "icon": {"kind": "emoji", "value": "🚀"}},
              {"repository": "example/later", "icon": {"kind": "video", "value": "x"}},
              {"repository": "example/none", "icon": null}
            ]}
            """.utf8)).icons
        #expect(icons == ["example/project": .picture(picture), "example/broken": .picture(nil),
                          "example/notes": .symbol("rocket"), "example/fun": .emoji("🚀")])
    }

    @Test func theOrganizationsIconGoesBeforeTheAccountsPicture() async {
        let server = IconServer(icons: ["example/project": .symbol("code-2"), "example/fun": .emoji("🚀"),
                                        "example/broken": .picture(nil), "example/later": .symbol("not-yet-here")],
                                pictures: ["example": picture])
        let icons = launch(server)
        #expect(icons.icon(of: "Example/Project") == nil)
        await icons.look(for: "Example/Project")
        await icons.look(for: "example/fun")
        await icons.look(for: "example/broken")
        #expect(icons.icon(of: "Example/Project") == .symbol("lucide-code-xml"))
        #expect(icons.icon(of: "example/fun") == .emoji("🚀"))
        #expect(icons.icon(of: "example/broken") == nil, "the letter, as on the Mac")
        #expect(await server.asked.isEmpty, "GitHub isn't asked for one that has its own")
        await icons.look(for: "example/later")
        #expect(icons.icon(of: "example/later") == .picture(picture))
        await icons.look(for: "Example/other")
        #expect(icons.icon(of: "Example/other") == .picture(picture))
        #expect(await server.asked == ["example"], "one question for all of an account's repositories")
        #expect(await server.lists == 1)
    }

    @Test func iconsAreReadAgainAfterAnHourAndPicturesAfterADay() async {
        let server = IconServer(pictures: ["example": nil])
        let icons = launch(server)
        await icons.look(for: "example/project")
        #expect(icons.icon(of: "example/project") == nil)
        clock.advance(3000)
        await icons.refresh()
        #expect(await server.lists == 1)
        await icons.refresh(asked: true)
        #expect(await server.lists == 2, "pulling down asks at once")
        clock.advance(3600)
        await icons.refresh()
        #expect(await server.lists == 3)
        await icons.look(for: "example/project")
        #expect(await server.asked == ["example"], "an account without a picture isn't asked for again the same day")
        clock.advance(86_400)
        await server.set(pictures: ["example": picture])
        await icons.look(for: "example/project")
        #expect(icons.icon(of: "example/project") == .picture(picture))
    }

    @Test func whatFailedIsReadAgainLaterOrOnceConnected() async throws {
        let server = IconServer(icons: ["example/notes": .emoji("🚀")], pictures: ["example": picture])
        await server.set(failing: true)
        let icons = launch(server)
        await icons.look(for: "example/project")
        await icons.look(for: "example/project")
        #expect(await server.lists == 1)
        #expect(await server.asked == ["example"])
        await server.set(failing: false)
        await icons.reconnected()
        #expect(icons.icon(of: "example/notes") == .emoji("🚀"))
        // The pictures follow without holding up what asked.
        for _ in 0..<200 where icons.icon(of: "example/project") == nil { try await Task.sleep(for: .milliseconds(5)) }
        #expect(icons.icon(of: "example/project") == .picture(picture))
        await icons.reconnected()
        #expect(await server.lists == 2, "nothing is missing any more")
    }

    /// Its row scrolled away or its screen closed: the other rows of the account wait for the same picture.
    @Test func aRowThatLeavesTheScreenTakesNoPictureAlong() async throws {
        let server = IconServer(pictures: ["example": picture])
        await server.set(wait: .milliseconds(50))
        let icons = launch(server)
        let leaving = Task { await icons.look(for: "example/project") }
        for _ in 0..<200 where await server.asked.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        await icons.look(for: "example/other")
        leaving.cancel()
        await leaving.value
        #expect(icons.icon(of: "example/other") == .picture(picture))
        #expect(await server.asked == ["example"])
    }

    @Test func aLaunchShowsTheIconsKeptByTheLastOne() async {
        let first = launch(IconServer(icons: ["example/notes": .picture(picture), "example/broken": .picture(nil)],
                                      pictures: ["example": picture]))
        await first.look(for: "example/project")
        await first.settled()

        let server = IconServer()
        await server.set(failing: true)
        let second = launch(server)
        await second.look(for: "example/project")
        #expect(second.icon(of: "example/notes") == .picture(picture) && second.icon(of: "example/broken") == nil)
        #expect(second.icon(of: "example/project") == .picture(picture))
        #expect(await server.lists == 0, "what was kept shows before it is read again")
        #expect(await server.asked.isEmpty)
        await second.refresh()
        #expect(second.icon(of: "example/notes") == .picture(picture), "a failed read takes nothing away")
        await second.refresh()
        #expect(await server.lists == 1)
    }

    @Test func anOrganizationLeftKeepsNothing() async throws {
        let server = IconServer(pictures: ["example": picture])
        let icons = launch(server)
        icons.invalidate()
        await icons.look(for: "example/project")
        #expect(await server.lists == 0)
        #expect(await server.asked.isEmpty)
        #expect(icons.icon(of: "example/project") == nil)
    }

    @Test func onlyTheNewestPicturesAreKept() {
        var kept = SavedRepositoryIcons()
        for day in 1...5 { kept.accounts["account-\(day)"] = .init(picture: nil, readAt: Date(timeIntervalSince1970: Double(day))) }
        kept.trim(to: 2)
        #expect(Set(kept.accounts.keys) == ["account-4", "account-5"])
    }

    @Test(arguments: [("Example-1/project", "example-1"), ("example_team/project", "example_team"), ("project", "project"),
                      ("/project", nil), ("exa.mple/project", nil), ("a?b/project", nil), ("", nil)])
    func aQuestionToGitHubNamesOnlyAnAccount(_ repository: String, _ account: String?) {
        #expect(RepositoryIcons.account(of: repository) == account)
    }

    @Test(arguments: [("https://avatars.githubusercontent.com/u/1?v=4", true), ("https://github.com/other.png", true),
                      ("http://avatars.githubusercontent.com/u/1", false), ("https://example.invalid/u/1", false),
                      ("https://githubusercontent.com.example.invalid/u/1", false)])
    func aPictureComesOnlyFromGitHub(_ url: String, _ allowed: Bool) {
        #expect(PictureRedirects.allows(URL(string: url)) == allowed)
    }

    @Test func aLargePictureIsMadeSmall() throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let large = UIGraphicsImageRenderer(size: CGSize(width: 480, height: 240), format: format).pngData {
            UIColor.red.setFill()
            $0.fill(CGRect(x: 0, y: 0, width: 480, height: 240))
        }
        let small = try #require(RepositoryPicture(large))
        #expect(small.image.size.width * small.image.scale == 120 && small.image.size.height * small.image.scale == 60)
        #expect(try JSONDecoder().decode(RepositoryPicture.self, from: JSONEncoder().encode(small)) == small)
        #expect(RepositoryPicture(Data("not a picture".utf8)) == nil)
    }
}

@MainActor private final class IconClock {
    var now = Date(timeIntervalSince1970: 1_000_000)
    func advance(_ seconds: TimeInterval) { now += seconds }
}

private actor IconServer: RepositoryIconReads {
    private var icons: [String: RepositoryIconChoice]
    private var pictures: [String: RepositoryPicture?]
    private var failing = false
    private var wait = Duration.zero
    private(set) var lists = 0
    private(set) var asked: [String] = []

    init(icons: [String: RepositoryIconChoice] = [:], pictures: [String: RepositoryPicture?] = [:]) {
        self.icons = icons
        self.pictures = pictures
    }

    func set(pictures: [String: RepositoryPicture?]) { self.pictures = pictures }
    func set(failing: Bool) { self.failing = failing }
    func set(wait: Duration) { self.wait = wait }

    func repositoryIcons(_ owner: OrganizationKey) async throws -> RepositoryIconList {
        lists += 1
        if failing { throw CloudReadFailure.transient }
        return RepositoryIconList(icons: icons)
    }

    func accountPicture(_ account: String) async throws -> RepositoryPicture? {
        asked.append(account)
        try await Task.sleep(for: wait)
        if failing { throw CloudReadFailure.transient }
        return pictures[account] ?? nil
    }
}
