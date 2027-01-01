import Foundation
import Testing
@testable import ZerosCore

struct NewChatTransferTests {
    @Test func onlyTheFirstQueueWithBothIdentitiesConsumesTheDraft() async throws {
        let cache = GRDBChatCache.inMemory()
        let chat = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                workspaceID: "workspace", chatID: "chat")
        let owner = chat.workspace.account
        let scope = SavedReadScope.workspace(organizationID: "org", workspaceID: "workspace")
        let other = SavedReadScope.workspace(organizationID: "other", workspaceID: "workspace")
        let draft = Data(#"{"chatID":"chat","messageID":"first","text":"hello"}"#.utf8)
        try await cache.save([scope, other].map { SavedReadChange("newChat.v1", in: $0, value: draft) },
                             of: owner, at: Date())
        func queue(_ id: String) throws -> ChatSendQueue {
            let request = CloudPromptRequest(chatId: "chat", userMessageId: id, agentId: .claude,
                                            prompt: [.text(text: "hello", annotations: nil)], startedAt: 1_790_000_000_000)
            var queue = ChatSendQueue()
            queue.enqueue(QueuedSend(try CloudPendingSend(request), id: id, text: "hello", createdAt: Date()))
            return queue
        }
        try await cache.save(queue("first"), for: ChatCacheKey(workspace: chat.workspace, chatID: "different"))
        try await cache.save(queue("different"), for: chat)
        #expect(try await cache.savedRead("newChat.v1", in: scope, of: owner)?.value == draft)
        let sent = try queue("first")
        try await cache.save(sent, for: chat)
        try await cache.save(sent, for: chat)
        #expect(try await cache.savedRead("newChat.v1", in: scope, of: owner) == nil)
        #expect(try await cache.savedRead("newChat.v1", in: other, of: owner)?.value == draft)
        #expect(try await cache.sendQueue(chat).entries.map(\.id) == ["first"])
    }
}

extension NewChatTransferTests {
    /// The source decision was never written. The destination queue alone must close the original written plan.
    @Test func interruptedPlanCommitsExactlyOneDestinationEvenAfterDrain() async throws {
        let cache = GRDBChatCache.inMemory()
        let destination = ChatCacheKey(environment: "alpha", accountID: "person", organizationID: "org",
                                       workspaceID: "workspace", chatID: "destination")
        let scope = SavedReadScope.workspace(organizationID: "org", workspaceID: "workspace")
        let owner = destination.workspace.account
        let marker = "newChat.handoffs.v1.source"
        let transfer = Data(#"{"sourceChatID":"source","planID":"plan","id":"first","title":"Plan","markdown":"Steps"}"#.utf8)
        func stage(_ key: ChatCacheKey) async throws {
            let change = SavedReadChange("newChat.plan.v1." + key.chatID, in: scope, value: transfer)
            try await cache.save([change], of: owner, at: Date())
        }
        func queue(_ key: ChatCacheKey, _ id: String) throws -> ChatSendQueue {
            let request = CloudPromptRequest(chatId: key.chatID, userMessageId: id, agentId: .codex,
                                            prompt: [.text(text: "Implement", annotations: nil)], startedAt: 1_790_000_000_000)
            var queue = ChatSendQueue()
            queue.enqueue(QueuedSend(try CloudPendingSend(request), id: id, text: "Implement", createdAt: Date()))
            return queue
        }
        try await stage(destination)
        try await cache.save(queue(destination, "another"), for: destination)
        #expect(try await cache.savedRead(marker, in: scope, of: owner) == nil)
        let sent = try queue(destination, "first")
        try await cache.save(sent, for: destination)
        try await cache.save(sent, for: destination)
        try await cache.save(ChatSendQueue(), for: destination)
        let saved = try await cache.savedRead(marker, in: scope, of: owner)
        let bytes = try #require(saved?.value)
        let mappings = try JSONDecoder().decode([String: [String: String]].self, from: bytes)
        #expect(mappings == ["plan": ["chatID": "destination", "messageID": "first"]])
        let second = ChatCacheKey(workspace: destination.workspace, chatID: "duplicate")
        try await stage(second)
        let duplicate = try queue(second, "first")
        await #expect(throws: (any Error).self) { try await cache.save(duplicate, for: second) }
        #expect(try await cache.sendQueue(second).entries.isEmpty)
        #expect(try await cache.savedRead(marker, in: scope, of: owner)?.value == bytes)
        let unrelated = SavedReadScope.workspace(organizationID: "other", workspaceID: "workspace")
        #expect(try await cache.savedRead(marker, in: unrelated, of: owner) == nil)
    }
}
