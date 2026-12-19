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

    /// Choices kept for an account, such as how Home's lists group, survive a relaunch, stay with their account and
    /// leave with it at sign-out.
    @Test func preferencesSurviveARelaunchAndLeaveWithTheAccount() async throws {
        let root = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        let person = ChatCacheKey.Account(environment: "alpha", accountID: "person")
        let other = ChatCacheKey.Account(environment: "alpha", accountID: "other")
        let saved = Data("{\"grouping\":\"status\"}".utf8)
        do {
            let cache = GRDBChatCache(directory: root)
            #expect(try await cache.preference("workspace-view", account: person) == nil)
            try await cache.save(preference: saved, named: "workspace-view", account: person)
        }
        let reopened = GRDBChatCache(directory: root)
        #expect(try await reopened.preference("workspace-view", account: person) == saved)
        #expect(try await reopened.preference("workspace-view", account: other) == nil)
        #expect(try await reopened.preference("something-else", account: person) == nil)
        try await reopened.save(preference: nil, named: "workspace-view", account: person)
        #expect(try await reopened.preference("workspace-view", account: person) == nil)
        try await reopened.save(preference: saved, named: "workspace-view", account: person)
        try await reopened.purge(person)
        try await reopened.activate(person)
        #expect(try await reopened.preference("workspace-view", account: person) == nil)
    }

    /// A workspace whose access ended is erased, and nothing that was on its way when it was erased can write it back:
    /// not a late transcript commit, a cold read, or a queue save. Only access confirmed again reopens it.
    @Test func workspacePurgeFencesLateWritesUntilAccessIsConfirmedAgain() async throws {
        let cache = GRDBChatCache.inMemory()
        let account = ChatCacheKey.Account(environment: "alpha", accountID: "person")
        let revoked = ChatCacheKey(workspace: .init(account: account, organizationID: "org", workspaceID: "AAAA-workspace"),
                                   chatID: "chat")
        let kept = ChatCacheKey(workspace: .init(account: account, organizationID: "org", workspaceID: "kept"), chatID: "chat")
        let row = CloudIndexedMessage(index: 0, msgId: "m", kind: "text", payload: "secret", createdAt: 1)
        let snapshot = TranscriptSnapshot(revision: 2, messageCount: 1, rows: [0: row], historyState: nil)
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "message", agentId: .claude,
                                         prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
        var queue = ChatSendQueue()
        queue.enqueue(QueuedSend(try CloudPendingSend(request), id: "message", text: "hello", createdAt: Date(timeIntervalSince1970: 1)))
        for key in [revoked, kept] {
            #expect(try await cache.commit(snapshot, replacing: try await cache.read(key)) == .committed)
            try await cache.save(queue, for: key)
        }
        let inFlight = try await cache.read(revoked)

        // The stream names workspaces in lowercase; the cache keeps the server's spelling.
        try await cache.purge(ChatCacheKey.Workspace(account: account, organizationID: "ORG", workspaceID: "aaaa-workspace"))
        #expect(try await cache.chatsWithSends(account) == [kept])
        #expect(try await cache.commit(snapshot, replacing: inFlight) == .invalidated)
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.read(revoked) }
        await #expect(throws: ChatCacheError.workspacePurged) { try await cache.save(queue, for: revoked) }
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.sendQueue(revoked) }
        #expect(try await cache.chatsWithSends(account) == [kept])
        #expect(try await cache.read(kept).snapshot == snapshot)
        #expect(try await cache.sendQueue(kept) == queue)

        try await cache.activate(revoked.workspace)
        let fresh = try await cache.read(revoked)
        #expect(fresh.snapshot == nil)
        #expect(try await cache.sendQueue(revoked) == ChatSendQueue())
        #expect(try await cache.commit(snapshot, replacing: inFlight) == .invalidated)
        #expect(try await cache.commit(snapshot, replacing: fresh) == .committed)
    }

    /// The account's organization list is authoritative: chats, queued messages and creates of an organization it no
    /// longer names are erased, every other organization's stay, and a late save can't bring one back until a later list
    /// names that organization again.
    @Test func leavingAnOrganizationErasesOnlyItsChatsAndQueues() async throws {
        let cache = GRDBChatCache.inMemory()
        let account = ChatCacheKey.Account(environment: "alpha", accountID: "person")
        let left = ChatCacheKey(workspace: .init(account: account, organizationID: "left", workspaceID: "w1"), chatID: "chat")
        let stayed = ChatCacheKey(workspace: .init(account: account, organizationID: "Stayed", workspaceID: "w2"), chatID: "chat")
        let row = CloudIndexedMessage(index: 0, msgId: "m", kind: "text", payload: "secret", createdAt: 1)
        let snapshot = TranscriptSnapshot(revision: 2, messageCount: 1, rows: [0: row], historyState: nil)
        let request = CloudPromptRequest(chatId: "chat", userMessageId: "message", agentId: .claude,
                                         prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
        var queue = ChatSendQueue()
        queue.enqueue(QueuedSend(try CloudPendingSend(request), id: "message", text: "hello", createdAt: Date(timeIntervalSince1970: 1)))
        for key in [left, stayed] {
            #expect(try await cache.commit(snapshot, replacing: try await cache.read(key)) == .committed)
            try await cache.save(queue, for: key)
        }
        var intent = CloudCreateIntent()
        _ = intent.key(for: CloudWorkspaceCreateRequest(organizationId: "left", repository: "example/notes")) { "key" }
        try await cache.save(intent, account: account, organizationID: "left")
        let late = try await cache.read(left)
        try await cache.purgeOrganizations(of: account, keeping: ["stayed"])
        #expect(try await cache.chatsWithSends(account) == [stayed])
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.createIntent(account, organizationID: "left") }
        #expect(try await cache.read(stayed).snapshot == snapshot)
        await #expect(throws: ChatCacheError.workspacePurged) { _ = try await cache.read(left) }
        await #expect(throws: ChatCacheError.workspacePurged) { try await cache.save(queue, for: left) }
        await #expect(throws: ChatCacheError.workspacePurged) {
            try await cache.save(intent, account: account, organizationID: "LEFT")
        }
        #expect(try await cache.commit(snapshot, replacing: late) == .invalidated)
        #expect(try await cache.chatsWithSends(account) == [stayed])

        // Invited back: the organization starts empty and saves again.
        try await cache.purgeOrganizations(of: account, keeping: ["stayed", "LEFT"])
        #expect(try await cache.read(left).snapshot == nil)
        #expect(try await cache.createIntent(account, organizationID: "left").key == nil)
        try await cache.save(queue, for: left)
        #expect(Set(try await cache.chatsWithSends(account)) == [left, stayed])
    }
}
