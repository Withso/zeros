import Foundation
import Testing
@testable import ZerosCore

struct NewSessionFilesTests {
    @Test func organizationFilesSurviveSweepButNotLossOfAccess() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let account = ChatCacheKey.Account(environment: "fixture", accountID: "account")
        let files = GRDBChatCache(directory: root).attachments
        let bytes = Data("draft".utf8)
        try await files.saveNewSessionFile(bytes, id: "photo", account: account, organizationID: "Org")
        try await files.sweep(account, before: .distantFuture)
        let again = GRDBChatCache(directory: root).attachments
        #expect(try await again.newSessionFile("photo", account: account, organizationID: "org") == bytes)
        await #expect(throws: AttachmentFilesError.self) {
            try await again.newSessionFile("photo", account: account, organizationID: "other")
        }
        await #expect(throws: AttachmentFilesError.self) {
            try await again.saveNewSessionFile(bytes, id: "../bad", account: account, organizationID: "Org")
        }
        try await again.purgeOrganizations(of: account, keeping: [])
        await #expect(throws: ChatCacheError.self) {
            try await again.saveNewSessionFile(bytes, id: "late", account: account, organizationID: "Org")
        }
        try await again.purgeOrganizations(of: account, keeping: ["org"])
        await #expect(throws: AttachmentFilesError.self) {
            try await again.newSessionFile("photo", account: account, organizationID: "Org")
        }
    }

    @Test func queueCommitKeepsTransferAfterTheQueueForgetsTheTurn() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let chat = ChatCacheKey(environment: "fixture", accountID: "person", organizationID: "org",
                                workspaceID: "workspace", chatID: "chat")
        let account = chat.workspace.account
        let scope = SavedReadScope.organization("org")
        let cache = GRDBChatCache(directory: root)
        let destination = try JSONSerialization.jsonObject(with: JSONEncoder().encode(chat))
        let source = try JSONSerialization.data(withJSONObject: [
            "destination": destination, "receipt": "create", "waiting": [["id": "first"], ["id": "next"]]
        ])
        try await cache.save([SavedReadChange("newSession.v1", in: scope, value: source)], of: account, at: Date())
        for id in ["first", "next"] {
            let request = CloudPromptRequest(chatId: "chat", userMessageId: id, agentId: .claude,
                                             prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
            var queue = ChatSendQueue()
            queue.enqueue(QueuedSend(try CloudPendingSend(request), id: id, text: "hello", createdAt: Date()))
            try await cache.save(queue, for: chat)
            try await cache.save(ChatSendQueue(), for: chat)
        }
        let reopened = GRDBChatCache(directory: root)
        let marker = try #require(try await reopened.savedRead("newSession.sent.v1", in: scope, of: account))
        let ids = try JSONDecoder().decode([String: Set<String>].self, from: marker.value)
        #expect(ids == ["create": ["first", "next"]])
        try await reopened.purgeOrganizations(of: account, keeping: [])
        try await reopened.purgeOrganizations(of: account, keeping: ["org"])
        #expect(try await reopened.savedRead("newSession.sent.v1", in: scope, of: account) == nil)
    }

    @Test func firstPhotoTransferKeepsLaterTypingAndOtherTilesOnDisk() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let chat = ChatCacheKey(environment: "fixture", accountID: "person", organizationID: "org",
                                workspaceID: "workspace", chatID: "chat")
        let first = GRDBChatCache(directory: root)
        let photo = ComposerItem(id: "photo", kind: .photo, name: "Photo.jpg", detail: "400 KB", mimeType: "image/jpeg",
                                 size: 400 * 1024, file: "photo", state: .uploaded(path: "photo", absolutePath: "/workspace/photo"))
        let later = ComposerItem(id: "later", kind: .file, name: "later.txt", detail: "4 B", mimeType: "text/plain",
                                 size: 4, file: "later", state: .waiting)
        try await first.attachments.write(Data(count: photo.size), as: photo.id, in: chat)
        try await first.attachments.write(Data("next".utf8), as: later.id, in: chat)
        try await first.attachments.save(ComposerDraft(text: ComposerText("first first after"), items: [photo, later],
                                                      changedAt: Date()), for: chat)
        let upload = WaitingUpload(target: .message, text: ComposerText("first"), items: [photo], agent: .claude,
                                   model: nil, effort: nil, permissionMode: nil, preamble: nil, firstMessageID: "original")
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "original", agentId: .claude,
                                         prompt: [.text(text: "first", annotations: nil)], startedAt: 1_790_000_000_000)
        var row = QueuedSend(try CloudPendingSend(request), id: upload.id, text: "first",
                             attachments: [photo.name], createdAt: Date())
        row.upload = upload
        var queue = ChatSendQueue()
        queue.enqueue(row)
        try await first.save(queue, for: chat)

        let again = GRDBChatCache(directory: root)
        let sent = try #require(try await again.sendQueue(chat).entries.first?.upload)
        #expect(sent.fromNewSession == true && sent.id == "original" && sent.items == [photo])
        try await again.attachments.finishFirstUpload(sent, in: chat)
        try await again.attachments.finishFirstUpload(sent, in: chat)
        try await again.save(ChatSendQueue(), for: chat)

        let twice = GRDBChatCache(directory: root)
        let kept = try #require(try await twice.attachments.draft(chat))
        #expect(kept.text.string == " first after" && kept.items == [later])
        #expect(try await twice.sendQueue(chat).isEmpty)
    }

    @Test func twoStartsKeepSeparateTransferMarkersAcrossTwoLaunches() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let cache = GRDBChatCache(directory: root)
        let scope = SavedReadScope.organization("org")
        let chats = ["one", "two"].map {
            ChatCacheKey(environment: "fixture", accountID: "person", organizationID: "org", workspaceID: $0, chatID: $0)
        }
        let account = chats[0].workspace.account
        let headers = try chats.map { chat -> [String: Any] in
            ["destination": try JSONSerialization.jsonObject(with: JSONEncoder().encode(chat)),
             "receipt": chat.chatID, "waiting": [["id": chat.chatID]]]
        }
        let data = try JSONSerialization.data(withJSONObject: ["waiting": [], "starts": headers])
        try await cache.save([SavedReadChange("newSession.v1", in: scope, value: data)], of: account, at: Date())
        for chat in chats {
            let id = chat.chatID
            let request = CloudPromptRequest(chatId: id, userMessageId: id, agentId: .claude,
                                             prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
            var queue = ChatSendQueue()
            queue.enqueue(QueuedSend(try CloudPendingSend(request), id: id, text: "hello", createdAt: Date()))
            try await cache.save(queue, for: chat)
            try await cache.save(ChatSendQueue(), for: chat)
        }
        for _ in 0..<2 {
            let disk = GRDBChatCache(directory: root)
            let saved = try #require(try await disk.savedRead("newSession.sent.v1", in: scope, of: account))
            let ids = try JSONDecoder().decode([String: Set<String>].self, from: saved.value)
            #expect(ids == ["one": ["one"], "two": ["two"]])
        }
    }
}
