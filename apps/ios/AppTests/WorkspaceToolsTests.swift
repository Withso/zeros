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
            await tools.read(key(), server: { _ in answer }, live: { live })
            #expect(tools.list?.tools.map(\.id) == (live == partial ? ["a"] : live.tools.map(\.id)))
        }
    }

    @Test func oneAnswerIsEnoughAndTheLastOneSurvivesGoingOffline() async throws {
        let tools = WorkspaceTools()
        let answer = try server()
        let live = try ZerosCore.SessionToolList(["state": "ready", "entries": []])
        await tools.read(key(), server: { _ in throw CloudReadFailure.unavailable }, live: { throw CloudReadFailure.unavailable })
        #expect(tools.failed)
        await tools.read(key(), server: { _ in throw CloudReadFailure.unavailable }, live: { live })
        #expect(!tools.failed && tools.list == live)
        await tools.read(key(), server: { _ in answer }, live: { throw CloudReadFailure.unavailable })
        #expect(!tools.failed && tools.list?.tools.first?.id == "a")
        await tools.read(key(), server: { _ in throw URLError(.notConnectedToInternet) }, live: { nil })
        #expect(!tools.failed && tools.list?.tools.first?.id == "a")
    }

    @Test func theServerShowsWhileLiveIsStillWaiting() async throws {
        let tools = WorkspaceTools()
        let answer = try server()
        let gate = AsyncStream<Void>.makeStream()
        let pending = Task {
            await tools.read(key(), server: { _ in answer }, live: {
                for await _ in gate.stream {}
                return try ZerosCore.SessionToolList(["state": "ready", "entries": []])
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
            }, live: { live })
        }
        try await sessionWait { tools.list == live }
        gate.continuation.finish()
        await pending.value
        #expect(tools.list == live)
    }

    @Test func aLateAnswerCannotFollowAnAccountChange() async throws {
        let tools = WorkspaceTools()
        let answer = try server()
        let gate = AsyncStream<Void>.makeStream()
        let started = AsyncStream<Void>.makeStream()
        let pending = Task {
            await tools.read(key(), server: { _ in
                started.continuation.finish()
                for await _ in gate.stream {}
                return answer
            }, live: { nil })
        }
        for await _ in started.stream {}
        tools.invalidate()
        let next = WorkspaceTools()
        await next.read(key("two"), server: { _ in nil }, live: { nil })
        gate.continuation.finish()
        await pending.value
        #expect(tools.list == nil && next.list == nil)
    }
}
