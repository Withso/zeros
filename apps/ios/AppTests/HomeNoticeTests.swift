import Foundation
import Observation
import Testing
import ZerosCore
@testable import Zeros

/// Home says one thing at a time above its list: when that list is older than the server's, or that you only read here.
@MainActor
struct HomeNoticeTests {
    private struct Refused: Error {}
    private static let page = WorkspacePage(ids: ["a"], confirmedAt: Date(timeIntervalSince1970: 1_790_000_000))

    @Test func aListThatRefreshedSaysNothing() async {
        let list = Resource<WorkspacePage>()
        await list.load { Self.page }
        #expect(HomeNotice.of(list, online: true) == nil)
    }

    @Test func theFirstThatIsTrueWins() async {
        let list = Resource(retaining: Self.page)
        await list.load { throw Refused() }
        #expect(HomeNotice.of(list, online: false, reconnecting: true, viewOnly: true) == .offline)
        #expect(HomeNotice.of(list, online: true, reconnecting: true, viewOnly: true) == .reconnecting)
        #expect(HomeNotice.of(list, online: true, viewOnly: true) == .notUpToDate)
        await list.load { Self.page }
        #expect(HomeNotice.of(list, online: true, viewOnly: true) == .viewOnly)
    }

    @Test func aListReadAgainStaysNotUpToDateUntilItIsNew() async {
        let list = Resource(retaining: Self.page)
        await list.load { throw Refused() }
        await list.load {
            #expect(HomeNotice.of(list, online: true) == .notUpToDate)
            return Self.page
        }
        #expect(HomeNotice.of(list, online: true) == nil)
    }

    @Test func aListAskedForInItsPlaceThatDidNotComeSaysSo() async {
        let list = Resource<WorkspacePage>()
        await list.load { Self.page }
        #expect(HomeNotice.of(list, missed: true, online: true) == .notUpToDate)
    }

    /// Nothing to show has its own screen.
    @Test func withoutAListOnlyViewOnlyIsSaid() async {
        let list = Resource<WorkspacePage>()
        await list.load { throw Refused() }
        #expect(HomeNotice.of(list, online: true, reconnecting: true) == nil)
        #expect(HomeNotice.of(list, online: false) == nil)
        #expect(HomeNotice.of(nil, online: false, viewOnly: true) == .viewOnly)
    }

    /// As on the Mac: a cloud workspace takes a Pro seat that isn't on hold. A server that names no seat decides itself.
    @Test(arguments: [("\"pro\"", true, false), ("\"free\"", true, true), ("\"hold\"", true, true), ("null", true, false),
                      ("\"free\"", false, false)])
    func onlyAProSeatStartsWorkspaces(seat: String, cloud: Bool, viewOnly: Bool) throws {
        let json = """
        {"id": "o", "slug": "o", "name": "O", "role": "member", "isPersonal": false,
         "workspaceCapabilities": {"local": true, "cloud": \(cloud)}, "teamCapabilities": {"multiple": false, "canCreate": false},
         "seat": \(seat)}
        """
        let organization = try JSONDecoder().decode(CloudOrganizationSummary.self, from: Data(json.utf8))
        #expect(organization.viewOnly == viewOnly)
    }

    @Test func aStreamAwayForAMomentSaysNothing() async throws {
        let connection = HomeConnection(patience: .milliseconds(100))
        connection.stream(away: true)
        connection.stream(away: false)
        try await Task.sleep(for: .milliseconds(200))
        #expect(!connection.reconnecting)
    }

    @Test func aStreamAwayForLongIsReconnectingUntilItIsBack() async throws {
        let connection = HomeConnection(patience: .milliseconds(20))
        connection.stream(away: true)
        #expect(!connection.reconnecting)
        try await reconnecting(connection)
        connection.stream(away: false)
        #expect(!connection.reconnecting)
    }

    /// Time without a network doesn't count: the stream gets as long again once the network is back.
    @Test func theNetworksReturnGivesTheStreamItsTimeAgain() async throws {
        let connection = HomeConnection(patience: .milliseconds(20))
        connection.stream(away: true)
        try await reconnecting(connection)
        connection.network(online: false)
        #expect(!connection.online && !connection.reconnecting)
        try await Task.sleep(for: .milliseconds(60))
        connection.network(online: true)
        #expect(connection.online && !connection.reconnecting)
        try await reconnecting(connection)
    }

    /// Losing the network redraws Home by itself, also while no chat is open.
    @Test func homeFollowsTheNetwork() {
        let connection = HomeConnection()
        let changed = Changed()
        withObservationTracking { _ = connection.online } onChange: { changed.mark() }
        connection.network(online: false)
        #expect(changed.marked && !connection.online)
    }

    private func reconnecting(_ connection: HomeConnection) async throws {
        for _ in 0..<200 where !connection.reconnecting { try await Task.sleep(for: .milliseconds(10)) }
        #expect(connection.reconnecting)
    }
}

private final class Changed: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var marked: Bool { lock.withLock { value } }
    func mark() { lock.withLock { value = true } }
}
