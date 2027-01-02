import Testing
@testable import ZerosCore
@testable import Zeros

@MainActor
struct RemoteHistoryPageTests {
    @Test func storedHistoryUsesTheSessionPageMaker() async throws {
        let scope = try RemoteScope(hostID: "00000000-0000-4000-8000-000000000001", workspaceID: "00000000-0000-4000-8000-000000000002",
                                    chatID: "00000000-0000-4000-8000-000000000003", generation: 1)
        let capabilities = try RemoteCapabilities(catalog: ["operations": [
            ["operation": "chats.history", "revision": 1, "state": "available"],
            ["operation": "chats.historyChanges", "revision": 1, "state": "available"]
        ]], accepted: ["operation-catalog"])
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

extension RemoteHistoryPageTests {
    private func page(stored: Bool, _ make: @Sendable (String) -> CloudJSONValue) async throws -> SessionPage {
        try await SessionPageMaker().make(snapshot(stored: stored, make), .init())
    }

    private func snapshot(stored: Bool, _ make: @Sendable (String) -> CloudJSONValue) async throws -> TranscriptSnapshot {
        let scope = try RemoteScope(hostID: "00000000-0000-4000-8000-000000000001", workspaceID: "00000000-0000-4000-8000-000000000002",
                                    chatID: "00000000-0000-4000-8000-000000000003", generation: 1)
        let names = stored ? ["chats.history", "chats.historyChanges"] : ["messages.window"]
        let catalog: CloudJSONValue = ["operations": .array(names.map {
            ["operation": .string($0), "revision": 1, "state": "available"]
        })]
        let capabilities = try RemoteCapabilities(catalog: catalog, accepted: ["operation-catalog"])
        let reply = make(scope.chatID)
        let policy = RemoteRequestPolicy(scope: scope, capabilities: capabilities, current: { true }) { RemoteReply($0, result: reply) }
        return try await RemoteHistory(policy).newest()
    }

    @Test func omittedSearchDetailsAreNotAnEmptySearch() async throws {
        let page = try await page(stored: true) { chat in
            ["chatId": .string(chat), "cursor": .string(String(repeating: "a", count: 32)), "hasOlder": false, "rows": [
                ["msgId": "start", "ord": 1, "createdAt": 1, "message": ["kind": "text", "role": "user", "text": "go"]],
                ["msgId": "missing", "ord": 2, "createdAt": 2, "message": ["kind": "tool", "toolCallId": "a",
                    "title": "Find", "toolKind": "search", "updatedAt": 2, "status": "completed"]],
                ["msgId": "empty", "ord": 3, "createdAt": 3, "message": ["kind": "tool", "toolCallId": "b",
                    "title": "Find", "toolKind": "search", "updatedAt": 3, "status": "completed", "content": []]]
            ]]
        }
        let steps = page.items.flatMap { item -> [SessionStep] in
            if case .work(let work) = item { return work.steps }
            return []
        }
        let first = try #require(steps.first { $0.id == "missing" })
        let second = try #require(steps.first { $0.id == "empty" })
        #expect(first.kind == .searched && second.kind == .searched)
        #expect(SessionStepBoxes.make(first).isEmpty)
        #expect(SessionStepBoxes.make(second).count == 1)
    }

    @Test func unavailableRowsReachTheSessionFeed() async throws {
        let stored = try await page(stored: true) { chat in
            ["chatId": .string(chat), "cursor": .string(String(repeating: "a", count: 32)), "hasOlder": false, "rows": [
                ["msgId": "start", "ord": 1, "createdAt": 1, "message": ["kind": "omitted", "userTurn": true]],
                ["msgId": "step", "ord": 2, "createdAt": 2, "message": ["kind": "omitted", "turnId": "start"]]
            ]]
        }
        let window = try await page(stored: false) { chat in
            ["chatId": .string(chat), "hasOlder": false, "entries": [
                ["turnId": .string(chat), "seq": 1, "recordedAt": 1, "kind": "user", "text": "go"],
                ["turnId": .string(chat), "seq": 2, "recordedAt": 2, "kind": "gap", "missing": 2]
            ]]
        }
        func unavailable(_ page: SessionPage) -> [String] {
            page.items.compactMap { if case .unknown(let id) = $0 { id } else { nil } }
        }
        #expect(unavailable(stored) == ["start", "step"])
        #expect(unavailable(window).count == 1)
    }
}

extension RemoteHistoryPageTests {
    @Test func completedSearchUpdatesRetainContentAvailability() async throws {
        let page = try await page(stored: false) { chat in
            ["chatId": .string(chat), "hasOlder": false, "entries": [
                ["turnId": .string(chat), "seq": 1, "recordedAt": 1, "kind": "user", "text": "go"],
                ["turnId": .string(chat), "seq": 2, "recordedAt": 2, "kind": "update", "update":
                    ["sessionUpdate": "tool_call", "toolCallId": "a", "kind": "search", "title": "Find", "status": "in_progress"]],
                ["turnId": .string(chat), "seq": 3, "recordedAt": 3, "kind": "update", "update":
                    ["sessionUpdate": "tool_call_update", "toolCallId": "a", "status": "completed"]],
                ["turnId": .string(chat), "seq": 4, "recordedAt": 4, "kind": "update", "update":
                    ["sessionUpdate": "tool_call", "toolCallId": "b", "kind": "search", "title": "Find", "status": "completed", "content": []]]
            ]]
        }
        let steps = page.items.flatMap { item -> [SessionStep] in
            if case .work(let work) = item { return work.steps }
            return []
        }
        try #require(steps.count == 2)
        #expect(SessionStepBoxes.make(steps[0]).isEmpty)
        #expect(SessionStepBoxes.make(steps[1]).count == 1)
    }
}

extension RemoteHistoryPageTests {
    @Test func cloudPayloadCannotDeclareUnavailableRows() async throws {
        let row = CloudIndexedMessage(index: 0, msgId: "user", kind: "text",
            payload: #"{"kind":"text","role":"user","text":"go","remoteGap":true,"remoteOmitted":true}"#, createdAt: 1)
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: 1, rows: [0: row], historyState: nil)
        let page = await SessionPageMaker().make(snapshot, .init())
        guard case .message = page.items.first else { Issue.record("Missing user message"); return }
        #expect(page.items.count == 1)
    }

    @Test func missingEditBaseIsNotAnEmptyFile() async throws {
        let page = try await page(stored: true) { chat in
            ["chatId": .string(chat), "cursor": .string(String(repeating: "a", count: 32)), "hasOlder": false, "rows": [
                ["msgId": "start", "ord": 1, "createdAt": 1, "message": ["kind": "text", "role": "user", "text": "go"]],
                ["msgId": "base", "ord": 2, "createdAt": 2, "message": ["kind": "tool", "toolCallId": "a",
                    "title": "Edit", "toolKind": "edit", "updatedAt": 2, "status": "completed",
                    "content": [["type": "diff", "path": "a", "newText": "new"]]]],
                ["msgId": "empty", "ord": 3, "createdAt": 3, "message": ["kind": "tool", "toolCallId": "b",
                    "title": "Edit", "toolKind": "edit", "updatedAt": 3, "status": "completed",
                    "content": [["type": "diff", "path": "b", "oldText": "", "newText": "new"]]]]
            ]]
        }
        let steps = page.items.flatMap { item -> [SessionStep] in
            if case .work(let work) = item { return work.steps }
            return []
        }
        try #require(steps.count == 2)
        #expect(SessionDiff(steps[0].row) == nil)
        #expect(SessionDiff(steps[1].row)?.added == 1)
    }
}

extension RemoteHistoryPageTests {
    @Test func aFailedStepWithoutItsOutputDoesNotClaimThereWasNoReason() async throws {
        let page = try await page(stored: true) { chat in
            ["chatId": .string(chat), "cursor": .string(String(repeating: "a", count: 32)), "hasOlder": false, "rows": [
                ["msgId": "start", "ord": 1, "createdAt": 1, "message": ["kind": "text", "role": "user", "text": "go"]],
                ["msgId": "missing", "ord": 2, "createdAt": 2, "message": ["kind": "tool", "toolCallId": "a",
                    "title": "Build", "toolKind": "other", "updatedAt": 2, "status": "failed"]],
                ["msgId": "empty", "ord": 3, "createdAt": 3, "message": ["kind": "tool", "toolCallId": "b",
                    "title": "Build", "toolKind": "other", "updatedAt": 3, "status": "failed", "content": []]],
                ["msgId": "helper", "ord": 4, "createdAt": 4, "message": ["kind": "tool", "toolCallId": "c",
                    "title": "Look", "toolKind": "subagent", "updatedAt": 4, "status": "failed"]],
                ["msgId": "quiet", "ord": 5, "createdAt": 5, "message": ["kind": "tool", "toolCallId": "d",
                    "title": "Look", "toolKind": "subagent", "updatedAt": 5, "status": "failed", "content": []]]
            ]]
        }
        let steps = page.items.flatMap { item -> [SessionStep] in
            if case .work(let work) = item { return work.steps }
            return []
        }
        let missing = try #require(steps.first { $0.id == "missing" }), empty = try #require(steps.first { $0.id == "empty" })
        #expect(missing.state == .failed && empty.state == .failed)
        #expect(SessionStepBoxes.make(missing).isEmpty)
        #expect(SessionStepBoxes.make(empty).map(\.copyText) == ["It failed and gave no reason"])
        let helper = try #require(page.helpers["helper"]), quiet = try #require(page.helpers["quiet"])
        #expect(helper.state == .failed && helper.line == nil)
        #expect(quiet.state == .failed && quiet.line == "It failed and gave no reason")
    }
}

extension RemoteHistoryPageTests {
    @Test func cloudRowsWithoutADetailStayAsTheyWere() async throws {
        let payloads = [#"{"kind":"text","role":"user","text":"go"}"#, "broken",
            #"{"kind":"tool","toolCallId":"a","title":"Edit","toolKind":"edit","status":"completed","content":[{"type":"diff","path":"a","newText":"new"}]}"#,
            #"{"kind":"tool","toolCallId":"b","title":"Look","toolKind":"subagent","status":"failed"}"#]
        let rows = payloads.enumerated().map { index, payload in
            (index, CloudIndexedMessage(index: index, msgId: "m\(index)", kind: index == 0 ? "text" : "tool", payload: payload, createdAt: index + 1))
        }
        let snapshot = TranscriptSnapshot(revision: 1, messageCount: rows.count, rows: Dictionary(uniqueKeysWithValues: rows), historyState: nil)
        let page = await SessionPageMaker().make(snapshot, .init())
        #expect(page.items.contains { if case .unknown(let id) = $0 { id == "m1" } else { false } })
        let steps = page.items.flatMap { item -> [SessionStep] in
            if case .work(let work) = item { return work.steps }
            return []
        }
        let edit = try #require(steps.first { $0.id == "m2" })
        #expect(SessionDiff(edit.row)?.added == 1)
        #expect(page.helpers.values.map(\.line) == ["It failed and gave no reason"])
    }

    @Test func aRowIsReadAgainWhenOnlyItsAvailabilityChanges() async throws {
        let row = CloudIndexedMessage(index: 0, msgId: "user", kind: "text", payload: #"{"kind":"text","role":"user","text":"go"}"#, createdAt: 1)
        var snapshot = TranscriptSnapshot(revision: 1, messageCount: 1, rows: [0: row], historyState: nil)
        let maker = SessionPageMaker()
        let before = await maker.make(snapshot, .init())
        snapshot.availability = ["user": .unavailable]
        let after = await maker.make(snapshot, .init())
        guard case .message = before.items.first, case .unknown = after.items.first else { Issue.record("The row kept its old reading"); return }
        func read(_ availability: TranscriptSnapshot.Availability) -> SessionRow {
            SessionRow(id: row.msgId, kind: row.kind, payload: row.payload, createdAt: 1, availability: availability)
        }
        #expect(read(.unavailable) != read(.available) && read(.available) == read(.available))
    }
}

/// What a computer records stands in the fields that the page already reads for Cloud.
extension RemoteHistoryPageTests {
    /// A turn that a computer with numbered entries recorded.
    private func turn(_ bodies: [[String: CloudJSONValue]]) async throws -> TranscriptSnapshot {
        try await snapshot(stored: false) { chat in
            let all = [["kind": "user", "text": "go"]] + bodies
            return ["chatId": .string(chat), "hasOlder": false, "entries": .array(all.enumerated().map { index, body in
                .object(body.merging(["turnId": .string(chat), "seq": .integer(Int64(index + 1)), "recordedAt": .integer(Int64(index + 1))]) { $1 })
            })]
        }
    }

    private func step(_ fields: [String: CloudJSONValue]) -> [String: CloudJSONValue] {
        ["kind": "update", "update": .object(fields.merging(["sessionUpdate": "tool_call", "toolCallId": "a"]) { $1 })]
    }

    private var words: [String: CloudJSONValue] { ["kind": "text", "text": "Half an answer"] }

    @Test(arguments: [false, true])
    func aReadStepNamesItsFile(stored: Bool) async throws {
        let read = step(["kind": "read", "title": "Read", "status": "completed", "locations": [["path": "src/prices.ts"]]])
        let snapshot = stored ? try await snapshot(stored: true) { chat in
            ["chatId": .string(chat), "cursor": .string(String(repeating: "a", count: 32)), "hasOlder": false, "rows": [
                ["msgId": "start", "ord": 1, "createdAt": 1, "message": ["kind": "text", "role": "user", "text": "go"]],
                ["msgId": "read", "ord": 2, "createdAt": 2, "message": ["kind": "tool", "toolCallId": "a", "title": "Read", "toolKind": "read",
                    "updatedAt": 2, "status": "completed", "locations": [["path": "src/prices.ts"]]]]
            ]]
        } : try await turn([read])
        let page = await SessionPageMaker().make(snapshot, .init())
        let steps = page.items.flatMap { item -> [SessionStep] in if case .work(let work) = item { work.steps } else { [] } }
        #expect(steps.map(\.kind) == [.read] && steps.map(\.title) == ["Read prices.ts"])
    }

    @Test func aPlanWaitsForYouUntilItIsDecided() async throws {
        func plan(_ status: String) -> [String: CloudJSONValue] {
            step(["kind": "switch_mode", "title": "ExitPlanMode", "status": .string(status), "content": [["type": "text", "text": "# Plan"]]])
        }
        let waiting = try await SessionPageMaker().make(turn([plan("pending")]), .init(working: true))
        #expect(waiting.pendingAsk == .plan(SessionPlan(markdown: "# Plan")))
        let decided = step(["kind": "switch_mode", "title": "ExitPlanMode", "status": "completed"])
        let update = ["kind": "update", "update": CloudJSONValue.object(["sessionUpdate": "tool_call_update", "toolCallId": "a", "status": "completed"])]
        let page = try await SessionPageMaker().make(turn([plan("pending"), update, ["kind": "done", "stopReason": "end_turn"]]), .init())
        #expect(page.pendingAsk == nil)
        #expect(page.items.compactMap { if case .plan(let row) = $0 { row.plan } else { nil } } == ["# Plan"])
        // Without its text there is nothing to approve.
        let empty = try await SessionPageMaker().make(turn([decided]), .init())
        #expect(!empty.items.contains { if case .plan = $0 { true } else { false } })
    }

    @Test func aComputersOwnWordsAreAQuietNote() async throws {
        let chat = "00000000-0000-4000-8000-000000000003"
        let notice: [String: CloudJSONValue] = ["kind": "update", "update": ["sessionUpdate": "agent_message_chunk",
            "messageId": .string("host-notice:" + chat), "text": "Nothing came for an hour."]]
        let page = try await SessionPageMaker().make(turn([words, notice, ["kind": "done", "stopReason": "failed"]]), .init())
        #expect(page.items.compactMap { if case .note(_, let text) = $0 { text } else { nil } } == ["Nothing came for an hour."])
    }

    @Test(arguments: ["cancelled", "interrupted", "failed", "end_turn"])
    func aStoppedAnswerAndAnInterruptedOneSayHowTheyEnded(reason: String) async throws {
        let snapshot = try await turn([words, ["kind": "done", "stopReason": .string(reason)]])
        let page = await SessionPageMaker().make(snapshot, .init())
        let lines = SessionStopLines.all(page.items, snapshot, stops: [], elsewhere: [])
        #expect(lines.count == (reason == "cancelled" ? 1 : 0))
        let troubles = SessionTroubleTurn(snapshot)?.troubles(agent: "") { _ in "" }
        #expect(troubles == (reason == "interrupted" || reason == "failed" ? [.stopped] : []))
    }

    @Test func anInterruptedAnswerOnAMacSaysSoToo() async throws {
        let snapshot = try await snapshot(stored: true) { chat in
            ["chatId": .string(chat), "cursor": .string(String(repeating: "a", count: 32)), "hasOlder": false, "rows": [
                ["msgId": "start", "ord": 1, "createdAt": 1, "message": ["kind": "text", "role": "user", "text": "go", "interruption": "restart"]],
                ["msgId": "answer", "ord": 2, "createdAt": 2, "message": ["kind": "text", "role": "agent", "text": "Half an answer"]]
            ]]
        }
        #expect(SessionTroubleTurn(snapshot)?.troubles(agent: "") { _ in "" } == [.stopped])
    }
}
