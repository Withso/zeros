import Foundation
import Testing
@testable import ZerosCore

private typealias Value = CloudJSONValue

private struct Example: Decodable, Sendable {
    let call: String
    let sends: Value?
    let gets: [Value]
    let right: Bool

    var result: Value? { gets.last?["result"]?["result"] }
    var request: Value? { sends?["request"] }
    var params: Value? { sends?["params"] ?? request?["params"] }
}

private struct Recording {
    let examples: [Example]
    let identity: RemoteIdentity
    let scope: RemoteScope
    let capabilities: RemoteCapabilities

    init(_ kind: RemoteHostKind) throws {
        struct File: Decodable { let examples: [Example] }
        let name = kind == .mac ? "paired-mac" : "linux-windows"
        guard let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures") else {
            throw RemoteError.invalid
        }
        examples = try JSONDecoder().decode(File.self, from: Data(contentsOf: url)).examples
        guard let first = examples.first(where: { $0.call == "event.message" })?.gets.first,
              let cursor = first["cursor"], let event = first["event"],
              let catalog = examples.first(where: { $0.call == "session.operations" })?.result else { throw RemoteError.invalid }
        let fields = try cursor.fields("hostId profileId controllerId grantEpoch bootId sequence")
        identity = try RemoteIdentity(profileID: fields.id("profileId"), controllerID: fields.id("controllerId"),
                                      grantEpoch: fields.int("grantEpoch"), bootID: fields.id("bootId"))
        scope = try RemoteScope(hostID: fields.id("hostId"), workspaceID: event["workspaceId"]?.string ?? "",
                                chatID: event["chatId"]?.string ?? "", generation: 1)
        let accepted = try examples.filter { $0.call == "session.capabilities" }.flatMap { round -> [Value] in
            guard let values = round.gets.first?["result"]?["result"]?["accepted"]?.array else { throw RemoteError.invalid }
            return values
        }
        capabilities = try RemoteCapabilities(kind: kind, catalog: catalog, accepted: Set(accepted.compactMap(\.string)))
    }
}

struct RemoteRecordingTests {
    @Test(arguments: [RemoteHostKind.linux, .mac])
    func pagesCannotExceedTheRequestedLimit(_ kind: RemoteHostKind) async throws {
        let recording = try Recording(kind)
        let operation = kind == .mac ? "chats.history" : "messages.window"
        guard let page = recording.examples.first(where: { $0.call == operation && $0.right })?.result else {
            throw RemoteError.invalid
        }
        let source = RemoteRequestPolicy(scope: recording.scope, capabilities: recording.capabilities, current: { true }) {
            RemoteReply($0, result: page)
        }
        let request = try RemoteRequest(operation: operation, params: ["chatId": .string(recording.scope.chatID), "limit": 1])
        do {
            _ = try await source.request(request)
            Issue.record("Oversized page accepted")
        } catch RemoteError.invalid {}
    }
}

// Check the typed call before returning the complete recorded result on its lane.
private final class Replay: @unchecked Sendable {
    private let lock = NSLock()
    private var principal: Value
    private var example: Example?
    private var calls = 0

    init(_ recording: Recording) {
        principal = ["hostId": .string(recording.scope.hostID), "profileId": .string(recording.identity.profileID),
                     "controllerId": .string(recording.identity.controllerID), "grantEpoch": .integer(Int64(recording.identity.grantEpoch))]
    }

    func bind(_ identity: RemoteIdentity) {
        lock.withLock {
            if case .object(var fields) = principal {
                fields["controllerId"] = .string(identity.controllerID)
                principal = .object(fields)
            }
        }
    }

    func expect(_ next: Example) { lock.withLock { example = next } }
    var id: String { lock.withLock { example?.sends?["id"]?.string ?? "" } }
    var count: Int { lock.withLock { calls } }

    func reply(_ call: RemoteCall) throws -> RemoteReply {
        try lock.withLock {
            calls += 1
            guard let example, let request = example.request, let frame = example.gets.last,
                  example.sends?["type"] == .string(call.type.rawValue),
                  example.sends?["id"] == .string(call.id), example.call == call.operation,
                  request["principal"] == principal,
                  call.lane == (["answer", "AGENT_CANCEL"].contains(example.call) ? .control : .bulk)
            else { throw RemoteError.invalid }
            if call.type == .answer {
                guard call.params["answer"] == request["answer"], call.params["response"] == request["response"] else {
                    throw RemoteError.invalid
                }
            } else {
                guard request["operation"] == .string(call.operation), example.params == .object(call.params),
                      request["destination"] == ["kind": "workspace", "hostId": .string(call.scope.hostID),
                                                 "workspaceId": .string(call.scope.workspaceID)] else { throw RemoteError.invalid }
            }
            self.example = nil
            return RemoteReply(scope: call.scope, lane: call.lane, frame: frame)
        }
    }
}

extension RemoteRecordingTests {
    private func answer(_ value: Value) throws -> RemoteAnswer {
        if let id = value["optionId"]?.string { return .option(id) }
        if let name = value["decision"]?.string, let decision = RemoteAnswer.Decision(rawValue: name) { return .decision(decision) }
        guard let answers = value["answers"]?.array else { throw RemoteError.invalid }
        return .answers(try answers.map { answer in
            guard let choices = answer["choices"]?.array else { throw RemoteError.invalid }
            return .init(choices: try choices.map {
                guard case .integer(let number) = $0 else { throw RemoteError.invalid }
                return Int(number)
            }, text: answer["text"]?.string)
        })
    }

    @Test(arguments: [RemoteHostKind.linux, .windows, .mac])
    func recordedConversation(_ kind: RemoteHostKind) async throws {
        let recording = try Recording(kind)
        let scope = recording.scope
        let replay = Replay(recording)
        let source = RemoteRequestPolicy(scope: scope, capabilities: recording.capabilities, current: { true },
                                         identity: recording.identity, now: { 0 }, nextID: { replay.id }, send: replay.reply)
        let live = RemoteHistory(source)
        let pages = RemoteHistory(source, now: { .seconds(replay.count) }, sleep: { _ in throw RemoteError.invalid })
        var prompt: RemotePrompt?
        var responder = source
        var changes = 0
        let examples = recording.examples
        for (index, example) in examples.enumerated() {
            let call = example.call
            let prior = replay.count
            if let request = example.request, !call.hasPrefix("session.") {
                replay.expect(example)
                let reset = example.result?["reset"] == true
                let permitted = reset || example.right
                do {
                    if call == "answer" {
                        guard let prompt, let response = request["response"] else { throw RemoteError.invalid }
                        let local = request["principal"]?["controllerId"] == .string(recording.identity.controllerID)
                        let answered = try await (local ? source : responder).answer(prompt, answer(response))
                        #expect(answered)
                    } else if permitted && !reset && (call == "messages.window" || call == "chats.history") {
                        guard case .integer(let limit) = example.params?["limit"] else { throw RemoteError.invalid }
                        if example.params?["before"] != nil || example.params?["beforeMsgId"] != nil {
                            _ = try await pages.older(limit: Int(limit))
                        } else {
                            _ = try await pages.newest(limit: Int(limit))
                        }
                    } else if call == "chats.historyChanges" && !reset {
                        // The preceding notice already consumed this reply.
                        continue
                    } else {
                        let typed = try RemoteRequest(operation: call, params: example.params ?? .null)
                        let result = try await source.request(typed)
                        guard result == example.result else { throw RemoteError.invalid }
                    }
                    if !permitted { Issue.record("Unexpected request at example \(index)") }
                } catch {
                    if permitted { Issue.record("Request rejected at example \(index)") }
                }
                #expect(replay.count == prior + (permitted ? 1 : 0))
            }
            for frame in example.gets where frame["type"] != "result" {
                let lane: RemoteLane = frame["type"] == "prompt-pending" ? .control : .bulk
                let reply = RemoteReply(scope: scope, lane: lane, frame: frame)
                let pushed: RemotePush
                if let controller = frame["cursor"]?["controllerId"]?.string, controller != recording.identity.controllerID {
                    // The final options belong to another controller.
                    await #expect(throws: RemoteError.stale) { _ = try await source.receive(reply) }
                    let identity = try RemoteIdentity(profileID: recording.identity.profileID, controllerID: controller,
                                                      grantEpoch: recording.identity.grantEpoch, bootID: recording.identity.bootID)
                    replay.bind(identity)
                    responder = RemoteRequestPolicy(scope: scope, capabilities: recording.capabilities, current: { true },
                                                    identity: identity, now: { 0 }, nextID: { replay.id }, send: replay.reply)
                    pushed = try await responder.receive(reply)
                } else {
                    pushed = try await source.receive(reply)
                }
                switch pushed {
                case .prompt(let offered): prompt = offered
                case .event(let value, let sequence):
                    if value["kind"] == "history" {
                        replay.expect(examples[index + 1])
                        try await pages.receive(value, from: scope, sequence: sequence, at: sequence)
                        changes += 1
                    } else if kind != .mac && value["kind"] != "queue" {
                        try await live.receive(value, from: scope, sequence: sequence, at: sequence)
                    }
                case .promptPending, .other: break
                }
            }
        }
        let snapshot = try await pages.snapshot()
        let rows = snapshot.rows.sorted { $0.key < $1.key }.map(\.value)
        let messages = rows.compactMap { row in
            ChatTranscriptMessage(CloudMessageRow(msgId: row.msgId, kind: row.kind, payload: row.payload,
                                                  createdAt: row.createdAt), index: row.index)
        }
        #expect(messages.count == rows.count)
        let tools = messages.filter { $0.kind == .tool }.count
        #expect(tools == 1)
        if kind == .mac {
            #expect(changes == 2)
            #expect(rows.count == 8)
            #expect(rows.last?.kind == "tool")
        } else {
            let current = try await live.snapshot()
            #expect(rows.count == 7)
            let sameIDs = rows.allSatisfy { current.rows[$0.index]?.msgId == $0.msgId }
            #expect(sameIDs)
            let sameText = messages.allSatisfy { message in
                guard let row = current.rows[message.index] else { return false }
                let fields = TranscriptJSON(row.payload)
                return fields?["text"]?.text == message["text"]?.text && fields?["toolCallId"]?.text == message["toolCallId"]?.text
            }
            #expect(sameText)
        }
    }
}

extension RemoteRecordingTests {
    @Test(arguments: ["chats.history", "chats.historyChanges"])
    func successfulResetReloadsTheNewestPage(_ operation: String) async throws {
        let recording = try Recording(.mac), scope = recording.scope
        let examples = recording.examples
        let reset = try #require(examples.first { $0.call == operation && $0.result?["reset"] == true })
        let fresh = try #require(examples.first { $0.call == "chats.history" && $0.right })
        let notices = examples.filter { $0.call == "event.history" }
        let changes = try #require(examples.first { $0.call == "chats.historyChanges" && $0.right })
        let missing = try #require(examples.first { $0.result?["reset"] == true }?.params?["beforeMsgId"])
        let unknown = try #require(examples.last { $0.result?["reset"] == true }?.params?["since"])
        let validReset = !reset.right && reset.gets.last?["result"]?["ok"] == true
        #expect(validReset)
        let replay = Replay(recording)
        let source = RemoteRequestPolicy(scope: scope, capabilities: recording.capabilities, current: { true },
                                         identity: recording.identity, nextID: { replay.id.isEmpty ? "seed" : replay.id }) { call in
            if call.id == "seed" {
                return RemoteReply(call, result: ["chatId": .string(scope.chatID), "cursor": unknown, "hasOlder": true,
                    "rows": [["ord": 42, "msgId": missing, "createdAt": 0,
                              "message": ["kind": "text", "role": "agent", "text": "old"]]]])
            }
            let reply = try replay.reply(call)
            if reply.frame["result"]?["result"]?["reset"] == true { replay.expect(fresh) }
            return reply
        }
        let history = RemoteHistory(source, now: { .seconds(replay.count) }, sleep: { _ in throw RemoteError.invalid })
        _ = try await history.newest(limit: 2)
        replay.expect(reset)
        if operation == "chats.history" { _ = try await history.older(limit: 20) }
        else {
            let notice: Value = ["kind": "history", "workspaceId": .string(scope.workspaceID),
                                 "chatId": .string(scope.chatID), "cursor": HistoryFixture.cursor("b")]
            try await history.receive(notice, from: scope, sequence: 0, at: 0)
        }
        let page = try await history.snapshot()
        #expect(page.rows.count == 2)
        let replaced = page.rows.values.allSatisfy { Value.string($0.msgId) != missing }
        #expect(replaced)
        replay.expect(changes)
        guard let frame = notices.first?.gets.first,
              case .event(let event, let sequence) = try await source.receive(.init(scope: scope, lane: .bulk, frame: frame)) else {
            throw RemoteError.invalid
        }
        try await history.receive(event, from: scope, sequence: sequence, at: sequence)
        #expect(replay.count == 3)
        let updated = try await history.snapshot()
        #expect(updated.rows.count == 3)
    }
}

private actor Directory {
    private var time = 0
    private(set) var calls = 0

    func advance(_ seconds: Int) { time += seconds }
    func send(_ call: RemoteCall) throws -> RemoteReply {
        calls += 1
        if time == 900 {
            return RemoteReply(scope: call.scope, lane: call.lane, frame: ["type": "result", "id": .string(call.id),
                "result": ["ok": false, "reason": "directory-expired"]])
        }
        return try RemoteReply(call, result: HistoryFixture.read("start"))
    }
}

extension RemoteRecordingTests {
    @Test func directoryExpiryRetainsHistoryUntilExplicitRetry() async throws {
        let recording = try Recording(.linux), directory = Directory()
        let source = RemoteRequestPolicy(scope: try HistoryFixture.scope(), capabilities: recording.capabilities, current: { true },
                                         identity: recording.identity) { try await directory.send($0) }
        let history = RemoteHistory(source)
        let initial = try await history.newest()
        await directory.advance(15 * 60)
        do {
            _ = try await history.newest()
            Issue.record("Expected a refusal")
        } catch RemoteError.directoryExpired {}
        for lane in [RemoteLane.bulk, .control] {
            await #expect(throws: RemoteError.invalid) {
                _ = try await source.receive(.init(scope: source.scope, lane: lane, frame: ["type": "access-ended", "reason": "revoked"]))
            }
        }
        #expect(await directory.calls == 2)
        let retained = try await history.snapshot()
        #expect(retained == initial)
        await directory.advance(1)
        let retried = try await history.newest()
        #expect(retried.rows == initial.rows)
        #expect(await directory.calls == 3)
    }
}
