import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct WorkspaceToolsTests {
    private func key(_ owner: String = "one") -> ChatCacheKey {
        ChatCacheKey(environment: "fixture", accountID: owner, organizationID: "organization", workspaceID: "here", chatID: "new")
    }

    private func server() throws -> CloudChatTools {
        try JSONDecoder().decode(CloudChatTools.self, from: Data(#"{"tools":[{"id":"a","name":"A","enabled":true,"state":"unknown"}]}"#.utf8))
    }

    private func stream(_ list: ZerosCore.SessionToolList) -> WorkspaceTools.Stream {
        AsyncStream { continuation in
            continuation.yield(list.tools.isEmpty ? .empty(list) : .rows(list))
            continuation.finish()
        }
    }

    @Test func aSecondLiveAnswerCanFillAnIncompleteList() async throws {
        let tools = WorkspaceTools(), answer = try server()
        let updates = WorkspaceTools.Stream.makeStream()
        let task = Task {
            await tools.read(key(), server: { _ in answer }, live: { updates.stream })
        }
        updates.continuation.yield(.empty(try .init(["state": "partial", "entries": []])))
        try await sessionWait { tools.list?.tools.first?.id == "a" }
        for status in ["connecting", "connected"] {
            let next = try ZerosCore.SessionToolList(["state": "ready", "entries": [["id": "b", "name": "B", "status": .string(status)]]])
            updates.continuation.yield(.rows(next))
            try await sessionWait { tools.list == next }
        }
        updates.continuation.yield(.failed)
        try await sessionWait { tools.list?.tools.first?.id == "a" }
        updates.continuation.finish()
        await task.value
    }

    @Test func onlyOneOtherSavedChatInThisWorkspace() async throws {
        let tools = WorkspaceTools()
        let chat = key()
        var asked: [ChatCacheKey] = []
        for (open, closed, expected) in [(["first", "second"], ["closed"], ["new", "first"]),
                                        ([], ["closed"], ["new", "closed"]), ([], [], ["new"])] {
            asked = []
            await tools.read(chat, open: open, closed: closed, server: { asked.append($0); return nil }, live: { nil })
            #expect(asked == expected.map { ChatCacheKey(workspace: chat.workspace, chatID: $0) })
            #expect(tools.idle && !tools.failed)
        }
    }

    @Test func onlyAnAuthoritativeLiveListReplacesTheServer() async throws {
        let tools = WorkspaceTools()
        let answer = try server()
        let partial = try ZerosCore.SessionToolList(["state": "partial", "entries": []])
        let empty = try ZerosCore.SessionToolList(["state": "ready", "entries": []])
        let rows = try ZerosCore.SessionToolList(["state": "partial", "entries": [["id": "b", "name": "B", "status": "connected"]]])
        for live in [partial, empty, rows] {
            await tools.read(key(), server: { _ in answer }, live: { self.stream(live) })
            #expect(tools.list?.tools.map(\.id) == (live == partial ? ["a"] : live.tools.map(\.id)))
        }
    }

    @Test func oneAnswerIsEnoughAndTheLastOneSurvivesGoingOffline() async throws {
        let tools = WorkspaceTools()
        let answer = try server()
        let live = try ZerosCore.SessionToolList(["state": "ready", "entries": []])
        await tools.read(key(), server: { _ in throw CloudReadFailure.unavailable }, live: { throw CloudReadFailure.unavailable })
        #expect(tools.failed)
        await tools.read(key(), server: { _ in throw CloudReadFailure.unavailable }, live: { self.stream(live) })
        #expect(!tools.failed && tools.list == live)
        await tools.read(key(), server: { _ in answer }, live: { throw CloudReadFailure.unavailable })
        #expect(!tools.failed && tools.list?.tools.first?.id == "a")
        await tools.read(key(), server: { _ in throw URLError(.notConnectedToInternet) }, live: { nil })
        #expect(!tools.failed && tools.list?.tools.first?.id == "a")
    }

    @Test func leavingTheRunEndsItsConnectionStatus() async throws {
        let tools = WorkspaceTools(), updates = WorkspaceTools.Stream.makeStream()
        let chat = key(), other = ChatCacheKey(workspace: key().workspace, chatID: "other")
        let live = try ZerosCore.SessionToolList(["state": "ready", "entries": [["id": "b", "name": "B", "status": "connected"]]])
        let task = Task {
            await tools.read(chat, agent: "claude", server: { _ in nil }, live: { updates.stream })
        }
        updates.continuation.yield(.rows(live))
        try await sessionWait { tools.list == live }
        #expect(tools.visible(in: other, agent: "claude", live: true) == nil)
        #expect(tools.visible(in: chat, agent: "codex", live: true) == nil)
        #expect(tools.visible(in: chat, agent: "claude", live: false)?.tools.first?.state == .notVerified)
        task.cancel()
        await task.value
        #expect(tools.list?.tools.first?.state == .notVerified)
    }

    @Test func aLostRunReturnsToTheWorkspaceList() async throws {
        let tools = WorkspaceTools(), answer = try server()
        let live = try ZerosCore.SessionToolList(["state": "ready", "entries": [["id": "b", "name": "B", "status": "connected"]]])
        await tools.read(key(), server: { _ in answer }, live: { self.stream(live) })
        #expect(tools.list == live)
        await tools.read(key(), server: { _ in throw URLError(.notConnectedToInternet) }, live: { nil })
        #expect(tools.list?.tools.map(\.id) == ["a"])
    }

    @Test func aLiveOnlyListIsNotAConnectionOfflineOrInAnotherChat() async throws {
        let tools = WorkspaceTools()
        let live = try ZerosCore.SessionToolList(["state": "ready", "entries": [
            ["id": "b", "name": "B", "status": "connected"], ["id": "c", "name": "C", "status": "connecting"]]])
        await tools.read(key(), server: { _ in nil }, live: { self.stream(live) })
        await tools.read(key(), server: { _ in throw URLError(.notConnectedToInternet) }, live: { nil })
        #expect(tools.list?.tools.map(\.state) == [.notVerified, .notVerified])
        let other = ChatCacheKey(workspace: key().workspace, chatID: "other")
        await tools.read(other, server: { _ in throw URLError(.notConnectedToInternet) }, live: { nil })
        #expect(tools.list == nil)
    }

    @Test func theServerShowsWhileLiveIsStillWaiting() async throws {
        let tools = WorkspaceTools()
        let answer = try server()
        let gate = AsyncStream<Void>.makeStream()
        let pending = Task {
            await tools.read(key(), server: { _ in answer }, live: {
                for await _ in gate.stream {}
                return try self.stream(ZerosCore.SessionToolList(["state": "ready", "entries": []]))
            })
        }
        try await sessionWait { tools.list?.tools.first?.id == "a" }
        gate.continuation.finish()
        await pending.value
        #expect(tools.list?.isComplete == true && tools.list?.tools.isEmpty == true)
    }

    @Test func aSlowServerCannotReplaceAnEarlierLiveAnswer() async throws {
        let tools = WorkspaceTools()
        let answer = try server()
        let live = try ZerosCore.SessionToolList(["state": "ready", "entries": []])
        let gate = AsyncStream<Void>.makeStream()
        let pending = Task {
            await tools.read(key(), server: { _ in
                for await _ in gate.stream {}
                return answer
            }, live: { self.stream(live) })
        }
        try await sessionWait { tools.list == live }
        gate.continuation.finish()
        await pending.value
        #expect(tools.list == live)
    }

    @Test func aLateAnswerCannotFollowAnAccountChange() async throws {
        let app = AppDependencies.fixture()
        await app.session.open()
        let first = try #require(app.session.scope)
        let chat = ChatCacheKey(workspace: first.key.workspace("here"), chatID: "chat")
        let tools = first.workspaces.work(chat.workspace).tools
        let answer = try server()
        let gate = AsyncStream<Void>.makeStream()
        let started = AsyncStream<Void>.makeStream()
        let pending = Task {
            await tools.read(chat, server: { _ in
                started.continuation.finish()
                for await _ in gate.stream {}
                return answer
            }, live: { nil })
        }
        for await _ in started.stream {}
        let other = try #require(app.session.organizations.first { $0.id != first.key.organizationID })
        app.session.select(other.id)
        let second = try #require(app.session.scope)
        let next = second.workspaces.work(second.key.workspace("here")).tools
        #expect(first !== second && !tools.valid)
        gate.continuation.finish()
        await pending.value
        #expect(tools.list == nil && next.list == nil)
    }
}
