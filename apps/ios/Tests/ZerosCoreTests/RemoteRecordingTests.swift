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
        capabilities = try RemoteCapabilities(catalog: catalog, accepted: Set(accepted.compactMap(\.string)))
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
                                         identity: recording.identity, nextID: { replay.id }, send: replay.reply)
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
                let permitted = call != "checkout.read" && (reset || example.right)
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
                                                    identity: identity, nextID: { replay.id }, send: replay.reply)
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
                    } else {
                        try await live.receive(value, from: scope, sequence: sequence, at: sequence)
                    }
                case .promptPending, .late, .other: break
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
        // The step's file stands where the chat reads it for Cloud.
        let files = rows.filter { $0.kind == "tool" }.map { TranscriptJSON($0.payload)?["rawInput"]?["file_path"]?.text }
        #expect(files == ["src/prices.ts"])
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
    @Test(arguments: [RemoteHostKind.linux, .windows, .mac])
    func statusAndReadOnlyFileEvidence(_ kind: RemoteHostKind) async throws {
        let recording = try Recording(kind)
        let replay = Replay(recording)
        let source = RemoteRequestPolicy(scope: recording.scope, capabilities: recording.capabilities,
                                         current: { true }, nextID: { replay.id }, send: replay.reply)
        let status = try #require(recording.examples.first { $0.call == "git.status" })
        replay.expect(status)
        let result = try await source.request(.init(operation: status.call, params: [:]))
        let expected: Value = [["path": "README.md", "index": " ", "worktree": "M"],
                               ["path": "src/prices.ts", "index": "M", "worktree": " "]]
        let matches = result["files"] == expected && result["truncated"] == false
        #expect(matches)
        let reads = recording.examples.filter { $0.call == "checkout.read" }
        #expect(reads.count == 3)
        for read in reads {
            guard let params = read.params, let path = params["path"]?.string,
                  ["src/prices.ts", "notes.txt", ".env"].contains(path) else { throw RemoteError.invalid }
            let readable = path == "src/prices.ts" || (path == "notes.txt" && kind != .mac)
            #expect(read.right == readable)
            if readable {
                let intact = read.result?["path"] == .string(path) && read.result?["digest"]?.string?.count == 64
                    && read.result?["text"]?.string?.utf8.count == (path == "notes.txt" ? 29 : 45)
                #expect(intact)
            } else {
                let refused = read.gets.first?["result"]?["reason"] == "failed" && read.result == nil
                #expect(refused)
            }
            await #expect(throws: RemoteError.unavailable) { _ = try await source.request(.init(operation: read.call, params: params)) }
        }
        #expect(replay.count == 1)
    }

    @Test(arguments: [RemoteHostKind.linux, .windows, .mac])
    func interleavedQueueAndSteer(_ kind: RemoteHostKind) async throws {
        let recording = try Recording(kind), scope = recording.scope
        let replay = Replay(recording)
        let (stream, ready) = AsyncStream<CheckedContinuation<Void, Never>>.makeStream()
        var iterator = stream.makeAsyncIterator()
        let source = RemoteRequestPolicy(scope: scope, capabilities: recording.capabilities, current: { true },
                                         identity: recording.identity, nextID: { replay.id }) { call in
            let reply = try replay.reply(call)
            await withCheckedContinuation { ready.yield($0) }
            return reply
        }
        let live = RemoteHistory(source)
        var delivered = 0
        for example in recording.examples {
            let events = example.gets.filter { $0["type"] == "event" }
            guard !events.isEmpty, events.allSatisfy({ ["message", "text", "done", "queue"].contains($0["event"]?["kind"]?.string ?? "") }) else { continue }
            let prior = replay.count
            var task: Task<Value, Error>?
            var pending: CheckedContinuation<Void, Never>?
            if let params = example.params {
                replay.expect(example)
                let operation = try RemoteRequest(operation: example.call, params: params)
                task = Task {
                    do { return try await source.request(operation) }
                    catch { ready.finish(); throw error }
                }
                pending = try #require(await iterator.next())
            }
            do {
                for frame in events {
                    let push = RemoteReply(scope: scope, lane: .bulk, frame: frame)
                    guard case .event(let event, let sequence) = try await source.receive(push) else { throw RemoteError.invalid }
                    try await live.receive(event, from: scope, sequence: sequence, at: sequence)
                    let state = await live.queued
                    if let id = event["operationId"]?.string {
                        #expect(state.contains(id) == (event["state"] == "queued"))
                    }
                    if event["kind"] == "queue" {
                        #expect(await live.paused == (event["paused"] != .null))
                    }
                    if event["kind"] == "done" {
                        #expect(await live.runningTurn == nil)
                    }
                    await #expect(throws: RemoteError.stale) { _ = try await source.receive(push) }
                    if task != nil { delivered += 1 }
                }
            } catch {
                pending?.resume()
                throw error
            }
            pending?.resume()
            if let task {
                let result = try await task.value
                let exact = result == example.result
                #expect(exact)
                #expect(replay.count == prior + 1)
            } else { #expect(replay.count == prior) }
        }
        ready.finish()
        #expect(delivered == (kind == .mac ? 6 : 7))
        #expect(replay.count == 6)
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

extension RemoteRecordingTests {
    @Test func authorityIsRequiredForQueueAndMessagePushes() async throws {
        let recording = try Recording(.mac)
        let catalog = try #require(recording.examples.first { $0.call == "session.operations" }?.result)
        let source = try RemoteRequestPolicy(scope: recording.scope, capabilities: .init(catalog: catalog,
            accepted: ["operation-catalog"]), current: { true }, identity: recording.identity) { _ in
            Issue.record("Unexpected call")
            throw RemoteError.invalid
        }
        let frames = recording.examples.flatMap(\.gets).filter {
            $0["event"]?["kind"] == "message" || $0["event"]?["kind"] == "queue"
        }
        #expect(frames.count >= 2)
        let history = RemoteHistory(source)
        for (index, frame) in frames.enumerated() {
            await #expect(throws: RemoteError.unavailable) {
                _ = try await source.receive(.init(scope: recording.scope, lane: .bulk, frame: frame))
            }
            let event = try #require(frame["event"])
            await #expect(throws: RemoteError.unavailable) {
                try await history.receive(event, from: recording.scope, sequence: index + 1, at: 0)
            }
        }
    }

    @Test func idlePromptWaitsForTheRecordedStart() async throws {
        let recording = try Recording(.mac), scope = recording.scope
        let examples = recording.examples
        let index = try #require(examples.indices.first { i in
            i > 0 && examples[i - 1].call == "event.done" && examples[i].result?["state"] == "queued"
        })
        let prompt = examples[index]
        let replay = Replay(recording)
        let source = RemoteRequestPolicy(scope: scope, capabilities: recording.capabilities, current: { true },
                                         identity: recording.identity, nextID: { replay.id }, send: replay.reply)
        let live = RemoteHistory(source)
        func push(_ offset: Int, at time: Int) async throws {
            guard let frame = examples[index + offset].gets.first,
                  case .event(let event, let sequence) = try await source.receive(.init(scope: scope, lane: .bulk, frame: frame)) else {
                throw RemoteError.invalid
            }
            try await live.receive(event, from: scope, sequence: sequence, at: time)
        }
        try await push(-1, at: 0)
        #expect(await live.runningTurn == nil)
        #expect(await live.queued.isEmpty)
        replay.expect(prompt)
        let result = try await source.request(.init(operation: prompt.call, params: prompt.params ?? .null))
        let queued = result == ["state": "queued", "ahead": 0]
        #expect(queued)
        try await push(0, at: 1)
        guard let id = prompt.request?["operationId"]?.string else { throw RemoteError.invalid }
        #expect(await live.queued == [id])
        #expect(await live.runningTurn == nil)
        #expect(replay.count == 1)
        try await push(1, at: 2001)
        #expect(await live.queued.isEmpty)
        let turn = try #require(await live.runningTurn)
        #expect(examples[index + 1].gets.first?["event"]?["turnId"] == .string(turn))
        await #expect(throws: RemoteError.stale) { try await push(1, at: 2001) }
        try await push(2, at: 2002)
        #expect(await live.runningTurn == turn)
        try await push(3, at: 2003)
        #expect(await live.runningTurn == nil)
        let page = try await live.snapshot()
        #expect(page.rows.isEmpty)
        #expect(replay.count == 1)
    }
}

extension RemoteRecordingTests {
    @Test(arguments: [RemoteHostKind.linux, .windows])
    func theRecordedApprovalKeepsItsChoices(_ kind: RemoteHostKind) throws {
        let recording = try Recording(kind)
        let event = try #require(recording.examples.flatMap(\.gets).compactMap { $0["event"] }.first { $0["kind"] == "permission" && $0["options"] != nil })
        let prompt = try RemotePrompt(scope: recording.scope, identity: recording.identity, event: event)
        let shown = try #require(prompt.approval)
        #expect(shown.options == [.init(id: "once", name: "Yes", kind: .allowOnce), .init(id: "chat", name: "Allow this command for this chat", kind: .allowAlways),
                                  .init(id: "no", name: "No", kind: .rejectOnce)])
        #expect(shown.call.title == "Bash" && shown.detail == "npm test" && shown.isCommand && !shown.remembers)
        guard case .option("chat") = try prompt.answer(shown.options[1]) else { Issue.record("Another choice"); return }
    }
}
