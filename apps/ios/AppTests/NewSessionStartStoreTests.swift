import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor
struct NewSessionStartStoreTests {
    private let owner = OrganizationKey(account: FixtureTransport.account,
                                        organizationID: "22222222-2222-4222-8222-222222222222")

    private func key(_ project: String) -> NewSessionStart.Scope {
        .init(organizationID: owner.organizationID, projectID: project, repository: "example/project")
    }

    @Test func aLateBranchListNeverChangesAnotherProject() async throws {
        let server = FixtureTransport()
        let store = NewSessionStartStore(owner: owner, transport: server)
        let first = key("first"), second = key("second")
        let entered = AsyncStream<Void>.makeStream(), resume = AsyncStream<Void>.makeStream()
        await server.replyToBranches {
            entered.continuation.finish()
            for await _ in resume.stream {}
            return [.init(name: "earlier", isDefault: true)]
        }
        let late = Task { await store.load(first, pulls: false) }
        for await _ in entered.stream {}
        #expect(store[first]?.branches.loading == true)
        #expect(store[second] == nil)
        await server.replyToBranches { [.init(name: "current", isDefault: true)] }
        await store.load(second, pulls: false)
        let current = try #require(store[second]?.branches)
        #expect(current.value?.matches("", defaultBranch: nil) == ["current"])
        resume.continuation.finish()
        await late.value
        #expect(store[first]?.branches.value?.matches("", defaultBranch: nil) == ["earlier"])
        #expect(current.value?.matches("", defaultBranch: nil) == ["current"])
        await server.replyToBranches { throw URLError(.notConnectedToInternet) }
        await store.load(second, pulls: false)
        #expect(current.failed && current.value?.matches("", defaultBranch: nil) == ["current"])
        await store.load(first, pulls: true)
        #expect(store[first]?.pulls.value?.matches("").first?.number == 214)
        #expect(store[second]?.pulls.value == nil)
        let wrong = NewSessionStart.Scope(organizationID: UUID().uuidString, projectID: "first", repository: first.repository)
        await store.load(wrong, pulls: false)
        #expect(store[wrong] == nil)
        store.invalidate()
        #expect(current.value == nil && store[first] == nil)
        await store.load(first, pulls: false)
        #expect(store[first] == nil)
    }

    @Test func denialRevokesBothListsAndARecoveryStartsCold() async throws {
        let server = FixtureTransport()
        let store = NewSessionStartStore(owner: owner, transport: server)
        let source = key("selected")
        await store.load(source, pulls: true)
        await store.load(source, pulls: false)
        let old = try #require(store[source])
        #expect(old.pulls.value != nil && old.branches.value != nil)
        await server.replyToBranches { throw CloudRefusal(status: 404, code: "github_repository_unavailable") }
        await store.load(source, pulls: false)
        #expect(old.pulls.value == nil && old.branches.value == nil)
        #expect(store[source]?.pulls.value == nil && store[source]?.branches.value == nil)
        await server.replyToBranches { [.init(name: "other", isDefault: true)] }
        await store.load(source, pulls: false)
        #expect(store[source]?.branches.value?.contains("other") == true)
        #expect(store[source]?.pulls.value == nil)
    }

    @Test func onlyRecentProjectsKeepTheirResults() async {
        let server = FixtureTransport()
        let store = NewSessionStartStore(owner: owner, transport: server)
        for i in 0...32 { await store.load(key(String(i)), pulls: false) }
        #expect(store[key("0")] == nil)
        #expect(store[key("32")]?.branches.value != nil)
    }
}
