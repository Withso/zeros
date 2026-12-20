import Foundation
import Observation
import Testing
import ZerosCore
@testable import Zeros

/// Home and its lists say when what they show is older than the server's: offline, or a refresh that failed.
@MainActor
struct StaleNoticeTests {
    private struct Refused: Error {}
    private static let saved = Date(timeIntervalSince1970: 1_790_000_000)
    private static let page = WorkspacePage(ids: ["a"], nextCursor: nil, confirmedAt: saved)

    @Test func aCopyThatRefreshedSaysNothing() async {
        let resource = Resource<WorkspacePage>()
        await resource.load { Self.page }
        #expect(StaleNotice.of(resource, online: true) == nil)
    }

    @Test func aFailedRefreshKeepsTheCopyAndSaysWhenItWasRead() async {
        let resource = Resource(retaining: Self.page)
        await resource.load { throw Refused() }
        #expect(resource.value != nil)
        #expect(StaleNotice.of(resource, online: true) == .refreshFailed(Self.saved))
    }

    @Test func offlineWinsOverTheFailureItCaused() async {
        let resource = Resource(retaining: Self.page)
        await resource.load { throw Refused() }
        #expect(StaleNotice.of(resource, online: false) == .offline(Self.saved))
        let fresh = Resource(retaining: Self.page)
        #expect(StaleNotice.of(fresh, online: false) == .offline(Self.saved))
    }

    @Test func nothingToShowGetsItsOwnScreenNotABanner() async {
        let resource = Resource<WorkspacePage>()
        await resource.load { throw Refused() }
        #expect(StaleNotice.of(resource, online: true) == nil)
        #expect(StaleNotice.of(resource, online: false) == nil)
        #expect(StaleNotice.of(nil, online: false) == nil)
    }

    @Test func aRetryClearsTheFailure() async {
        let resource = Resource(retaining: Self.page)
        await resource.load { throw Refused() }
        await resource.load { Self.page }
        #expect(StaleNotice.of(resource, online: true) == nil)
    }

    /// Home's notice and its spoken line follow the network path even while no chat is open, so losing the path
    /// redraws Home by itself, and the line is spoken once while the phone stays offline.
    @Test func homeFollowsTheNetworkPathWithNoChatOpen() {
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222")
        let registry = ChatRegistry(owner: owner, cache: GRDBChatCache.inMemory(), transport: FixtureTransport(),
                                    metadata: { _ in nil })
        let changed = Changed()
        withObservationTracking { _ = registry.online } onChange: { changed.mark() }
        registry.connectivity(online: false)
        #expect(changed.marked && !registry.online)
        #expect(registry.claimOfflineAnnouncement() && !registry.claimOfflineAnnouncement())
        registry.connectivity(online: true)
        registry.connectivity(online: false)
        #expect(registry.claimOfflineAnnouncement())
    }
}

private final class Changed: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var marked: Bool { lock.withLock { value } }
    func mark() { lock.withLock { value = true } }
}
