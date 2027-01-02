import Testing
@testable import ZerosCore
@testable import Zeros

@MainActor
struct RemoteHistoryPageTests {
    @Test func storedHistoryUsesTheSessionPageMaker() async throws {
        let scope = try RemoteScope(hostID: "00000000-0000-4000-8000-000000000001", workspaceID: "00000000-0000-4000-8000-000000000002",
                                    chatID: "00000000-0000-4000-8000-000000000003", generation: 1)
        let capabilities = try RemoteCapabilities(kind: .mac, catalog: ["operations": [
            ["operation": "chats.history", "revision": 1, "state": "available"],
            ["operation": "chats.historyChanges", "revision": 1, "state": "available"]
        ]])
        let source = RemoteRequestPolicy(scope: scope, capabilities: capabilities, current: { true }) { call in
            RemoteReply(call, result: ["chatId": .string(scope.chatID), "cursor": .string(String(repeating: "a", count: 32)),
                "turnOpening": ["msgId": "prompt", "ord": 1, "createdAt": 100,
                                "message": ["kind": "text", "role": "user", "text": "go"]],
                "rows": [["msgId": "answer", "ord": 2, "createdAt": 101,
                          "message": ["kind": "text", "role": "agent", "text": "updated", "turnId": "prompt"]]], "hasOlder": true])
        }
        let snapshot = try await RemoteHistory(source).newest()
        let maker = SessionPageMaker()
        let page = await maker.make(snapshot, .init())
        #expect(await maker.reads == 2)
        #expect(page.items.map(\.id) == ["prompt", "answer"])
    }
}

extension RemoteHistoryPageTests {
    @Test func theSessionDecoderKeepsOmissionsSeparateFromEmptyDetails() throws {
        var history = RemoteStoredHistory()
        try history.read(["chatId": "chat", "cursor": .string(String(repeating: "a", count: 32)), "hasOlder": false, "rows": [
            ["msgId": "prompt", "ord": 1, "createdAt": 100, "message": ["kind": "omitted", "userTurn": true]],
            ["msgId": "step", "ord": 2, "createdAt": 101, "message": ["kind": "omitted", "turnId": "prompt"]],
            ["msgId": "missing", "ord": 3, "createdAt": 102, "message":
                ["kind": "tool", "title": "", "status": "completed", "toolCallId": "a", "updatedAt": 102]],
            ["msgId": "empty", "ord": 4, "createdAt": 103, "message":
                ["kind": "tool", "title": "", "status": "completed", "toolCallId": "b", "updatedAt": 103,
                 "content": [], "locations": [], "todos": []]]
        ]], older: false)
        let rows = history.messages.map { SessionRow(id: $0.msgId, kind: $0.kind, payload: $0.payload, createdAt: $0.createdAt) }
        try #require(rows.count == 4)
        #expect(rows[0].startsTurn && rows[0].fields["remoteOmitted"] == true)
        #expect(!rows[1].isYours && rows[1].fields["remoteOmitted"] == true)
        #expect(rows[2].callID == "a" && rows[3].callID == "b")
        #expect(rows[2].fields["content"] == nil)
        #expect(rows[3].fields["content"] == [])
        #expect(rows[3].input["todos"] == [])
        for name: CloudJSONValue in ["content", "locations", "todos"] {
            #expect(rows[2].fields["remoteOmittedFields"]?.arrayValue?.contains(name) == true)
            #expect(rows[3].fields["remoteOmittedFields"]?.arrayValue?.contains(name) == false)
        }
    }
}
