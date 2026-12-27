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

    private static let reset: CloudJSONValue = ["applied": [["path": "a.swift"]], "conflicts": [], "skipped": [], "resetId": "reset-1"]

    @Test(arguments: [true, false]) func whatWasTakenAwayComesBackWhenTheNewMessageCantBeSaved(files: Bool) async throws {
        let model = try await open(["turns.reset": Self.reset, "turns.undoReset": [
            "restored": .array(files ? [["path": "a.swift", "result": "conflict"], ["path": "b.swift", "result": "restored"]] : []),
            "transcriptRestored": true, "messagesRestored": 4,
        ]])
        model.change(message)
        model.chat.change.putsFilesBack = files
        await #expect(throws: SendError.notSaved) { try await model.replace("yours") { throw SendError.notSaved } }
        #expect(model.chat.change == SessionChange(putsFilesBack: files), "The chat stands as before, and the next try begins anew")
        #expect(model.changesSent && model.composer.text.sent == "look at these", "Your words stay in the field")
        #expect(model.said?.id == (files ? "files-left" : nil))
    }

    @Test func bringingTheChatBackCanBeTriedAgain() async throws {
        let model = try await open(["turns.reset": Self.reset])
        await #expect(throws: SendError.notSaved) { try await model.replace("yours") { throw SendError.notSaved } }
        #expect(model.said?.id == "bring-back" && model.said?.action != nil)
        #expect(model.chat.change.taken == "reset-1" && model.chat.change.cut == "yours")
    }

    @Test func aChatThatWentOnStaysAsTheWorkspaceSays() async throws {
        let model = try await open(["turns.reset": Self.reset, "turns.undoReset": ["restored": [], "transcriptRestored": false, "messagesRestored": 0]])
        await #expect(throws: SendError.notSaved) { try await model.replace("yours") { throw SendError.notSaved } }
        #expect(model.chat.change.cut == nil && model.chat.change.taken == nil)
        #expect(model.chat.change.unsure == "yours", "Whether the message is still there shows with the next change")
    }

    @Test func aChangedMessageThatIsRefusedOffersWhatItReplaced() async throws {
        let model = try await open(["turns.reset": Self.reset])
        try await model.replace("yours") { "new" }
        #expect(model.chat.change.sent == "new" && model.chat.change.taken == "reset-1")
        model.changeTurned(.refused)
        #expect(model.said?.id == "undo-change" && model.said?.action?.title == "Undo")
        // It went after all: nothing can come back any more, and nothing says so.
        #expect(model.changeFate == .arrived)
        model.changeTurned(.arrived)
        #expect(model.said == nil && model.chat.change.taken == nil && model.chat.change.sent == nil)
    }

    @Test func nothingIsTakenAwayForAMessageThatCantGo() async throws {
        let model = try await open([:])
        let options = SendOptions()
        await #expect(throws: SendError.empty) { try await model.store.sender.check(SendContent(text: "", attachments: []), options: options) }
        try await model.store.sender.check(SendContent(text: "again", attachments: []), options: options)
        #expect(model.store.sender.queue.entries.isEmpty, "A check saves nothing")
        await #expect(throws: SendError.tooLarge) {
            try await model.store.sender.check(SendContent(text: String(repeating: "a", count: 40_000_000), attachments: []), options: options)
        }
    }
}
