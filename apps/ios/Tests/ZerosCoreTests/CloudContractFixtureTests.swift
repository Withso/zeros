import Foundation
import Testing
import ZerosCore

struct CloudContractFixtureTests {
    @Test func meFixture() throws {
        let me = try fixture("me", as: CloudMeResponse.self)

        #expect(me.workspaceAccess == "membership")
        #expect(me.user.displayName == nil)
        #expect(me.organizations == me.teams)
        #expect(me.organizations.first?.workspaceCapabilities.local == true)
    }

    @Test func workspaceListQueryAndResponseFixtures() throws {
        let query = try fixture("workspaces-list-query", as: CloudWorkspaceListQuery.self)
        let response = try fixture("workspaces-list-response", as: CloudWorkspaceListResponse.self)

        #expect(query.organizationId == "22222222-2222-4222-8222-222222222222")
        #expect(query.queryItems.first?.name == "organizationId")
        #expect(query.queryItems.first?.value == query.organizationId)
        #expect(response.workspaces.first?.placement == "cloud")
        #expect(response.workspaces.first?.capabilities.promptOutbox == 1)
        let empty = try fixture("workspaces-list-empty-response", as: CloudWorkspaceListResponse.self)
        #expect(empty.workspaces.isEmpty)
    }

    @Test func workspaceDetailAndLifecycleFixtures() throws {
        let detail = try fixture("workspace-detail-response", as: CloudWorkspaceResponse.self)
        let start = try fixture("workspace-start-response", as: CloudWorkspaceResponse.self)
        let stop = try fixture("workspace-stop-response", as: CloudWorkspaceResponse.self)

        #expect(detail.workspace.state == .stopped)
        #expect(detail.workspace.github?.prNumber == 12)
        #expect(detail.workspace.github?.prState == "draft")
        #expect(start.workspace.state == .starting)
        #expect(stop.workspace.state == .stopping)
    }

    @Test func chatsListHistoryFixtures() throws {
        let request = try fixture("history-chats-list-request", as: CloudHistoryRequest.self)
        let response = try fixture("history-chats-list-response", as: CloudHistoryReply<CloudChatListResult>.self)

        #expect(request == .chatsList)
        #expect(response.result.chats.first?.historyCache?.revision == 8)
        #expect(response.result.chats.first?.id == "chat-42")
        #expect(response.result.chatDeletions == ["chat-deleted"])
    }

    @Test func messageWindowHistoryFixtures() throws {
        let request = try fixture("history-messages-window-request", as: CloudHistoryRequest.self)
        let response = try fixture("history-messages-window-response", as: CloudHistoryReply<CloudMessageWindowResult>.self)

        #expect(request == .window(chatId: "chat-42", limit: 50, before: 0))
        #expect(response.result.messages.first?.msgId == "message-100")
        #expect(response.result.turnOpening?.msgId == "message-099")
        #expect(response.result.historyState?.revision == 3)
    }

    @Test func olderMessageWindowHistoryFixtures() throws {
        let request = try fixture("history-messages-window-older-request", as: CloudHistoryRequest.self)
        let response = try fixture("history-messages-window-older-response", as: CloudHistoryReply<CloudMessageWindowResult>.self)

        #expect(request == .older(chatId: "chat-42", beforeMsgId: "message-100", limit: 50))
        #expect(response.result.messages.first?.msgId == "message-099")
    }

    @Test func messagesSinceDeltaAndResyncFixtures() throws {
        let request = try fixture("history-messages-since-request", as: CloudHistoryRequest.self)
        let delta = try fixture("history-messages-since-response", as: CloudHistoryReply<CloudMessageDeltaResult>.self)
        let resync = try fixture("history-messages-since-resync-response", as: CloudHistoryReply<CloudMessageDeltaResult>.self)

        #expect(request == .since(chatId: "chat-42", revision: 5))
        guard case let .changes(base, revision, count, rows, _) = delta.result,
              case let .resync(resetRevision, resetCount) = resync.result else {
            Issue.record("Expected incremental changes and a separate resync reply"); return
        }
        #expect(base == 5 && revision == 6 && count == 2)
        #expect(rows.first?.index == 1)
        #expect(resetRevision == 6 && resetCount == 2)
    }

    @Test func promptSendFixturesKeepTheStableIdempotencyIdentity() throws {
        let request = try fixture("prompts-post-request", as: CloudPromptRequest.self)
        let response = try fixture("prompts-post-response", as: CloudPromptReply.self)
        let encoder = JSONEncoder()
        let roundTrip = try JSONDecoder().decode(CloudPromptRequest.self, from: encoder.encode(request))
        let body = try JSONDecoder().decode(CloudJSONValue.self, from: encoder.encode(request))
        let recorded = try fixture("prompts-post-request", as: CloudJSONValue.self)

        #expect(roundTrip.userMessageId == request.userMessageId)
        #expect(roundTrip.prompt.count == 5)
        #expect(roundTrip.bubble?.segments?.count == 3)
        #expect(response.receipt.userMessageId == request.userMessageId)
        #expect(response.receipt.workspaceState == .stopped)
        #expect(body == recorded)
    }

    @Test func promptStatusQueryAndReadOnlyQueueFixtures() throws {
        let query = try fixture("prompts-get-query", as: CloudPromptListQuery.self)
        let response = try fixture("prompts-get-response", as: CloudPromptListResponse.self)

        #expect(query.chatId == "chat-42")
        #expect(query.queryItems.map(\.name) == ["chatId", "after", "limit", "includePayload"])
        #expect(query.queryItems.last?.value == "false")
        #expect(response.items.first?.state == .queued)
        #expect(response.items.first?.payload == nil)
        #expect(response.queueRevision == 6)
    }

    @Test func promptStopRequestAndReplyFixtures() throws {
        let request = try fixture("prompts-stop-request", as: CloudPromptStopRequest.self)
        let response = try fixture("prompts-stop-response", as: CloudPromptStopReply.self)

        #expect(request.chatId == response.chatId)
        #expect(request.throughEpoch == "4")
        #expect(response.epoch == "5")
    }

    @Test(arguments: ["chats-list", "messages-window", "messages-window-older", "messages-since"])
    func historyRequestEncodesTheRecordedBody(_ operation: String) throws {
        let name = "history-\(operation)-request"
        let request = try fixture(name, as: CloudHistoryRequest.self)
        let sent = try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(request))
        #expect(sent == (try fixture(name, as: CloudJSONValue.self)))
    }

    @Test func rejectsIncompleteDelta() {
        let json = Data(#"{"resync":false,"revision":6,"messageCount":2}"#.utf8)
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(CloudMessageDeltaResult.self, from: json) }
    }

    private func fixture<T: Decodable & Sendable>(_ name: String, as type: T.Type) throws -> T {
        let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode(type, from: Data(contentsOf: url))
    }
}
