import Foundation
import Testing
import ZerosCore

struct WorkspaceRequestsTests {
    private func object(_ text: String) throws -> [String: CloudJSONValue] {
        guard case .object(let fields) = try JSONDecoder().decode(CloudJSONValue.self, from: Data(text.utf8)) else { return [:] }
        return fields
    }

    @Test func anOperationIsOneFrameWithItsOwnID() throws {
        let call = WorkspaceCall.operation("file.read", ["path": "App/Row.swift"])
        let frame = try object(call.encoded(id: "one", at: Date(timeIntervalSince1970: 1.5)))
        #expect(frame == ["id": "one", "source": "browser", "timestamp": 1500, "type": "WORKSPACE_REQUEST",
                          "op": "file.read", "params": ["path": "App/Row.swift"]])
        #expect(call.reads)
        // The workspace drops a first frame without a list of capabilities.
        let hello = try object(WorkspaceCall.connected.encoded(id: "two", at: Date(timeIntervalSince1970: 0)))
        #expect(hello["capabilities"] == [] && hello["protocolVersion"] == .integer(Int64(CloudBridge.protocolVersion)))
    }

    @Test(arguments: ["attachment.write", "file.write", "turns.reset", "messages.truncateFrom", "chats.upsert", "git.push", "made.up"])
    func whatChangesTheWorkspaceIsNotARead(op: String) { #expect(!WorkspaceCall.operation(op, [:]).reads) }

    @Test func answersAndRefusalsNameTheirRequest() throws {
        func parse(_ text: String) throws -> WorkspaceFrame { try .parse(Data(text.utf8)) }
        #expect(try parse(#"{"type":"WORKSPACE_RESPONSE","requestId":"a","op":"file.read","result":{"kind":"text"}}"#)
            == .answer(id: "a", ["kind": "text"]))
        #expect(try parse(#"{"type":"WORKSPACE_RESPONSE","requestId":"a","op":"file.write"}"#) == .answer(id: "a", nil))
        #expect(try parse(#"{"type":"WORKSPACE_ERROR","requestId":"a","op":"git.push","code":"NOT_FOUND","message":"No branch"}"#)
            == .refusal(id: "a", code: "NOT_FOUND", message: "No branch"))
        #expect(try parse(#"{"type":"AGENT_ERROR","requestId":"a","code":"session-expired","message":"Ended"}"#)
            == .refusal(id: "a", code: "session-expired", message: "Ended"))
        // An error of a turn, which no request waits for.
        #expect(try parse(#"{"type":"AGENT_ERROR","code":"agent","message":"Stopped"}"#) == .ignored)
        guard case let .answer(id, .object(loaded)) = try parse(
            #"{"type":"AGENT_SESSION_LOADED","requestId":"b","executionId":"run","response":{"backgroundTasks":{"tasks":[]}}}"#)
        else { Issue.record("Not an answer"); return }
        #expect(id == "b" && loaded["executionId"] == "run")
    }

    @Test func newsSaysWhatChangedAndWhere() throws {
        func parse(_ text: String) throws -> WorkspaceFrame { try .parse(Data(text.utf8)) }
        #expect(try parse(#"{"type":"DB_CHANGED","kinds":["messages"],"chatIds":["one"]}"#)
            == .news(.changed(kinds: ["messages"], chatIDs: ["one"])))
        #expect(try parse(#"{"type":"DB_CHANGED","kinds":["chats"]}"#) == .news(.changed(kinds: ["chats"], chatIDs: nil)))
        #expect(try parse(#"{"type":"AGENT_SESSION_UPDATE","chatId":"one","notification":{"sessionId":"s","update":{"sessionUpdate":"background_tasks_update","tasks":[]}}}"#)
            == .news(.session(chatID: "one", update: ["sessionUpdate": "background_tasks_update", "tasks": []])))
        #expect(try parse(#"{"type":"ENGINE_READY","capabilities":[]}"#) == .ready)
        #expect(try parse(#"{"type":"CONNECTION_REJECTED"}"#) == .rejected)
        #expect(try parse(#"{"type":"HEARTBEAT"}"#) == .ignored)
    }
}
