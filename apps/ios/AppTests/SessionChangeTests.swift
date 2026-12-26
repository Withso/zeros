import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// A message that the agent has already is changed: the workspace takes it and what followed away, once.
@MainActor struct SessionChangeTests {
    private func open(_ answers: [String: CloudJSONValue], live: AccountStreamLiveState = .idle) async throws -> SessionModel {
        var sample = SessionSample(messages: SessionSample.finished)
        sample.live = live
        sample.answers = answers
        let app = AppDependencies(transport: SessionSampleTransport(sample, base: FixtureTransport()), credentials: { FixtureTransport.account },
                                  cache: GRDBChatCache.inMemory(), now: { .now }, uuid: UUID.init)
        await app.session.open()
        let scope = try #require(app.session.scope)
        await scope.workspaces.load()
        let workspace = scope.key.workspace(SessionSampleTransport.workspaceID)
        await scope.workspaces.openWorkspace(workspace)
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)))
        for live in sample.stream { scope.apply(.live([workspace.workspaceID: live]), visibleChat: nil) }
        await store.sender.load()
        return SessionModel(store: store, scope: scope, select: { _ in })
    }

    private let message = SessionMessage(id: "yours", text: "look at these", attachments: [
        SessionAttachment(id: "a", name: "one.png", mimeType: "image/png", isImage: true, bytes: 2_048, path: ".context/attachments/a/one.png",
                          thumbnail: nil),
        SessionAttachment(id: "b", name: "old.png", mimeType: "image/png", isImage: true, bytes: nil, path: nil, thumbnail: "data:,"),
    ], sentAt: 1, canEdit: true)

    @Test func itsWordsAndFilesComeBackIntoTheField() async throws {
        let model = try await open([:])
        model.restore("half a thought")
        model.change(message)
        #expect(model.changesSent && model.fieldFocused && model.composer.text.sent == "look at these")
        #expect(model.composer.items.map(\.name) == ["one.png"], "Only the workspace’s files can go again")
        #expect(model.chat.change.putsFilesBack)
        model.stopEditing()
        #expect(!model.changesSent && model.composer.text.sent == "half a thought" && model.composer.items.isEmpty)
    }

    @Test func theChatStartsAgainOnceAndSaysWhatStayed() async throws {
        let model = try await open(["turns.reset": ["applied": [], "conflicts": [["path": "a.swift"]], "skipped": []]])
        try await model.startAgain(from: "yours")
        #expect(model.chat.change.cut == "yours" && model.chat.change.begun == "yours" && model.said?.id == "files-left")
        // The send failed after it: the next try doesn't ask the workspace again, which no longer has the message.
        model.dismissSaid()
        try await model.startAgain(from: "yours")
        #expect(model.said == nil)
    }

    @Test func anAgentAtWorkIsStoppedFirst() async throws {
        let done: CloudJSONValue = ["applied": [], "conflicts": [], "skipped": []]
        let model = try await open(["turns.reset": done], live: .working)
        #expect(model.store.sender.canStop)
        try await model.startAgain(from: "yours")
        #expect(model.store.sender.queue.stops?.count == 1 && model.store.sender.stop == .idle)
        #expect(model.chat.change.cut == "yours")
    }

    @Test func aRefusalKeepsTheChatAndYourWords() async throws {
        let model = try await open([:])
        model.change(message)
        await #expect(throws: SendError.inProgress) { try await model.startAgain(from: "yours") }
        #expect(model.chat.change.cut == nil && model.composer.note != nil && model.changesSent)
        // It was taken away after all, and only the answer got lost.
        model.chat.change.unsure = "yours"
        try await model.startAgain(from: "yours")
        #expect(model.chat.change.cut == "yours")
    }
}
