import Foundation
import Testing
@testable import ZerosCore

struct GRDBChatCacheTests {
    @Test func reopeningAndPurgingAccountFiles() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let alpha = ChatCacheKey(environment: "alpha", accountID: "../person", organizationID: "org",
                                 workspaceID: "workspace", chatID: "chat")
        let production = ChatCacheKey(environment: "production", accountID: "../person", organizationID: "org",
                                      workspaceID: "workspace", chatID: "chat")
        let row = CloudIndexedMessage(index: 3, msgId: "m", kind: "text", payload: "hello", createdAt: 1)
        let opening = CloudMessageRow(msgId: "start", kind: "text", payload: "opening", createdAt: 0)
        let snapshot = TranscriptSnapshot(revision: 9, messageCount: 4, rows: [3: row], historyState: nil,
                                          turnOpenings: [3: opening])
        let tail = TranscriptRange(revision: 9, messageCount: 4, indices: 3..<4, rows: [row],
                                   historyState: nil, turnOpening: opening)
        func directories() throws -> [URL] {
            try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
        }
        let oldRead: ChatCacheRead
        let alphaDirectory: URL
        do {
            let cache = GRDBChatCache(directory: root)
            let cold = try await cache.read(alpha)
            try #require(try await cache.replaceTail(tail, replacing: cold, atLeast: 0) == .committed)
            alphaDirectory = try #require(try directories().first)
            #expect(try alphaDirectory.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
            #if os(iOS) && !targetEnvironment(simulator)
            for file in try FileManager.default.contentsOfDirectory(at: alphaDirectory, includingPropertiesForKeys: nil) {
                let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
                #expect(attributes[.protectionKey] as? FileProtectionType == .completeUntilFirstUserAuthentication)
            }
            #endif
            let other = try await cache.read(production)
            try #require(try await cache.replaceTail(tail, replacing: other, atLeast: 0) == .committed)
            oldRead = try await cache.read(alpha)
            let dirs = try directories()
            try #require(dirs.count == 2)
        }
        let reopened = GRDBChatCache(directory: root)
        #expect(try await reopened.read(production).snapshot == snapshot)
        // No open Alpha pool in this process: sign-out must still erase the database and sidecars.
        try await reopened.purge(alpha.workspace.account)
        #expect(try directories().count == 1)
        #expect(FileManager.default.fileExists(atPath: alphaDirectory.path) == false)
        #expect(try await reopened.replaceTail(tail, replacing: oldRead, atLeast: 9) == .invalidated)
        #expect(try directories().count == 1)
        await #expect(throws: ChatCacheError.accountPurged) {
            let lateRead = try await reopened.read(alpha)
            _ = try await reopened.commit(snapshot, replacing: lateRead)
        }
        #expect(!FileManager.default.fileExists(atPath: alphaDirectory.path))
        await #expect(throws: ChatCacheError.accountPurged) { try await reopened.purge(alpha.workspace) }
        #expect(!FileManager.default.fileExists(atPath: alphaDirectory.path))
        #expect(try await reopened.replaceTail(tail, replacing: oldRead, atLeast: 9) == .invalidated)
        #expect(try await reopened.read(production).snapshot == snapshot)
        try await reopened.purge(production.workspace.account)
        try await reopened.purge(production.workspace.account)
        #expect(try directories().isEmpty)
    }

    @Test func queuedMessagesSurviveARelaunchAndLeaveWithTheAccount() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let chat = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org", workspaceID: "workspace",
                                chatID: "chat")
        let other = ChatCacheKey(workspace: .init(account: chat.workspace.account, organizationID: "org", workspaceID: "other"),
                                 chatID: "chat")
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "message", agentId: .claude,
                                         prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
        let pending = try CloudPendingSend(request)
        var queue = ChatSendQueue()
        queue.enqueue(QueuedSend(pending, id: "message", text: "hello", createdAt: Date(timeIntervalSince1970: 1)))
        queue.begin("message")
        do {
            let cache = GRDBChatCache(directory: root)
            #expect(try await cache.sendQueue(chat) == ChatSendQueue())
            try await cache.save(queue, for: chat)
            try await cache.save(queue, for: other)
        }
        let reopened = GRDBChatCache(directory: root)
        let saved = try await reopened.sendQueue(chat)
        #expect(saved == queue)
        #expect(saved.entries.first?.body == pending.body)
        #expect(Set(try await reopened.chatsWithSends(chat.workspace.account)) == [chat, other])

        try await reopened.save(ChatSendQueue(), for: chat)
        #expect(try await reopened.chatsWithSends(chat.workspace.account) == [other])
        try await reopened.purge(other.workspace)
        #expect(try await reopened.chatsWithSends(chat.workspace.account).isEmpty)

        try await reopened.save(queue, for: chat)
        try await reopened.purge(chat.workspace.account)
        try await reopened.activate(chat.workspace.account)
        #expect(try await reopened.sendQueue(chat) == ChatSendQueue())
    }
}
