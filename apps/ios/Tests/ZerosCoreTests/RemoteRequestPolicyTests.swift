import Foundation
import Testing
@testable import ZerosCore

private actor Outbox {
    var calls = [RemoteCall]()
    private var waiting = [CheckedContinuation<Void, Never>]()
    private var block = false

    func hold() { block = true }
    func release() {
        block = false
        for item in waiting { item.resume() }
        waiting.removeAll()
    }

    func send(_ call: RemoteCall) async -> RemoteReply {
        calls.append(call)
        if block && call.lane == .control { await withCheckedContinuation { waiting.append($0) } }
        return RemoteReply(call, result: ["answered": true])
    }
}

private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var time: Int
    init(_ time: Int) { self.time = time }
    var value: Int {
        get { lock.withLock { time } }
        set { lock.withLock { time = newValue } }
    }
}

struct RemoteRequestPolicyTests {
    private typealias F = HistoryFixture
    private let common = ["workspace.list", "workspace.get", "chats.list", "chats.queue", "chats.attachments", "chats.attachment",
                          "git.status", "git.changeCounts", "git.changeLineCounts", "git.diff", "chats.upsert", "chats.attach",
                          "chats.detach", "AGENT_PROMPT", "AGENT_CANCEL", "AGENT_UNQUEUE", "AGENT_RESUME_QUEUE"]
    private let window = ["messages.window", "messages.search", "chats.agent", "agents.list", "AGENT_STEER"]
    private let stored = ["chats.history", "chats.historyChanges"]
    private let denied = ["messages.windowOlder", "workspace.create", "chats.rename", "chats.delete", "chats.rewind",
                          "git.push", "git.commit", "checkout.read", "command.run", "AGENT_SET_MODE", "PTY_LIST",
                          "session.operations", "answer", "AGENT_PERMISSION", "unknown", "messages.Window"]
    private var all: [String] { common + window + stored + denied }

    private func policy(_ outbox: Outbox, catalog: CloudJSONValue? = nil,
                        grant: Int = 1,
                        accepted: Set<String> = ["operation-catalog", "authority", "questions", "permission-options"]) throws -> RemoteRequestPolicy {
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: grant, bootID: F.chat)
        return try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: catalog ?? F.catalog(all), accepted: accepted),
                                       current: { true }, identity: identity) { await outbox.send($0) }
    }

    private func requests() throws -> [CloudJSONValue] {
        let url = try #require(Bundle.module.url(forResource: "remote-requests", withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode([CloudJSONValue].self, from: Data(contentsOf: url))
    }

    @Test func exactIntersectionAndHostParameters() async throws {
        let expected = Set(common + window + stored)
        let sink = Outbox()
        let source = try policy(sink)
        let rows = try requests()
        #expect(Set(RemoteOperation.allCases.map(\.rawValue)) == Set(common + window + stored))
        #expect(Set(rows.compactMap { $0["operation"]?.string }) == Set(common + window + stored))
        for name in all { #expect(source.capabilities.offers(name) == expected.contains(name)) }
        for item in rows {
            guard let name = item["operation"]?.string, let params = item["params"] else { throw RemoteError.invalid }
            let request = try RemoteRequest(operation: name, params: params)
            if expected.contains(name) {
                _ = try await source.request(request)
                let sent = await sink.calls.last
                #expect(sent?.operation == name)
                #expect(sent?.lane.rawValue == item["lane"]?.string)
                #expect(sent?.type.rawValue == item["type"]?.string)
                let same = sent.map { CloudJSONValue.object($0.params) == params }
                #expect(same == true)
            } else {
                await #expect(throws: RemoteError.self) { _ = try await source.request(request) }
            }
        }
        #expect(await sink.calls.count == expected.count)
    }

    @Test func unknownNestedExtraAndUnadvertisedNeverReachSink() async throws {
        let sink = Outbox()
        let source = try policy(sink)
        for name in denied {
            await #expect(throws: RemoteError.self) { _ = try await source.request(.init(operation: name, params: [:])) }
        }
        for row in try requests() {
            guard let name = row["operation"]?.string, case .object(var input) = row["params"] else { throw RemoteError.invalid }
            input["extra"] = true
            await #expect(throws: RemoteError.self) { _ = try await source.request(.init(operation: name, params: .object(input))) }
        }
        let chat = CloudJSONValue.string(F.chat)
        let invalid: [(String, CloudJSONValue)] = [
            ("chats.upsert", ["chat": ["chatId": chat, "branch": "main"]]),
            ("chats.upsert", ["chatId": chat, "title": "title"]),
            ("chats.upsert", ["chat": ["chatId": chat, "agentId": "other"]]),
            ("chats.upsert", ["chat": ["chatId": chat, "title": ["role": "user"]]]),
            ("chats.upsert", ["chat": ["chatId": .string(F.turn)]]),
            ("chats.upsert", ["chat": ["chatId": "bad"]]),
            ("chats.queue", ["chatId": chat, "whole": .string(F.turn)]),
            ("AGENT_PROMPT", ["chatId": chat, "prompt": "go", "modeId": "bypass"]),
            ("AGENT_CANCEL", ["chatId": .string(F.turn), "turnId": .string(F.turn)]),
            ("messages.window", ["chatId": chat, "before": 0]),
            ("messages.search", ["query": " "]),
            ("git.diff", ["path": "../changes"]),
            ("chats.attachments", ["operationIds": [chat, chat]])
        ]
        for (name, params) in invalid {
            await #expect(throws: RemoteError.self) { _ = try await source.request(.init(operation: name, params: params)) }
        }
        let missing = try policy(sink, catalog: ["operations": [
            ["operation": "messages.window", "revision": 1, "state": "unavailable", "reason": "not-set-up"]
        ]])
        await #expect(throws: RemoteError.self) { _ = try await RemoteHistory(missing).newest() }
        await #expect(throws: RemoteError.self) { _ = try await missing.request(.init(operation: "workspace.list", params: [:])) }
        #expect(throws: RemoteError.self) { _ = try F.scope(hostID: "host") }
        #expect(throws: RemoteError.self) { _ = try policy(sink, catalog: F.catalog(["git.diff", "git.diff"])) }
        #expect(await sink.calls.isEmpty)
    }

    @Test func resultMustMatchIDScopeAndLaneBeforeDecodingHistory() async throws {
        for fault in 0...3 {
            let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(window), accepted: ["operation-catalog"]),
                                                 current: { true }) { call in
                RemoteReply(scope: try F.scope(hostID: fault == 0 ? F.turn : F.host), lane: fault == 1 ? .control : .bulk,
                            frame: ["type": "result", "id": .string(fault == 2 ? "unknown" : call.id),
                                    "result": ["ok": .bool(fault != 3), "result": try F.read("start")]])
            }
            await #expect(throws: RemoteError.self) { _ = try await RemoteHistory(source).newest() }
        }
    }

    @Test func urgentLimitDoesNotConsumeBulkCapacity() async throws {
        let sink = Outbox(), source = try policy(sink)
        await sink.hold()
        let cancel = try RemoteRequest(operation: "AGENT_CANCEL", params: ["chatId": .string(F.chat), "turnId": .string(F.turn)])
        let calls = (0..<256).map { _ in Task { try await source.request(cancel) } }
        while await sink.calls.count < 256 { await Task.yield() }
        await #expect(throws: RemoteError.self) { _ = try await source.request(cancel) }
        _ = try await source.request(.init(operation: "git.status", params: [:]))
        #expect(await sink.calls.count == 257)
        await sink.release()
        for call in calls { _ = try await call.value }
        _ = try await source.request(cancel)
        #expect(await Set(sink.calls.map(\.id)).count == 258)
    }
}

extension RemoteRequestPolicyTests {
    private func pushed(_ event: CloudJSONValue, sequence: Int = 1, grant: Int = 1) throws -> RemoteReply {
        try RemoteReply(scope: F.scope(), lane: .bulk, frame: [
            "type": "event", "cursor": ["profileId": .string(F.workspace), "controllerId": .string(F.turn),
                "bootId": .string(F.chat), "hostId": .string(F.host), "grantEpoch": .integer(Int64(grant)), "sequence": .integer(Int64(sequence))],
            "event": event
        ])
    }

    private func prompt(_ epoch: Int = 1, question: Bool = false, turn: String = F.turn) -> CloudJSONValue {
        var event: RemoteFields = ["kind": question ? "question" : "permission", "workspaceId": .string(F.workspace),
            "chatId": .string(F.chat), "turnId": .string(turn), "requestId": .string(F.host),
            "resolverEpoch": .integer(Int64(epoch)), "expiresAt": 200]
        if question {
            event["prompt"] = "Pick"
            event["questions"] = [["prompt": "Pick", "choices": [["label": "A"], ["label": "B"]], "several": false, "other": false]]
        } else {
            event["title"] = "Run"
            event["options"] = [["kind": "allow_once", "name": "Allow", "optionId": "yes"],
                                ["kind": "reject_once", "name": "Deny", "optionId": "no"],
                                ["kind": "allow_always", "name": "Always", "optionId": "keep"]]
        }
        return .object(event)
    }

    private func shown(_ source: RemoteRequestPolicy, _ event: CloudJSONValue, sequence: Int = 1, grant: Int = 1) async throws -> RemotePrompt {
        guard case .prompt(let prompt) = try await source.receive(pushed(event, sequence: sequence, grant: grant)) else {
            throw RemoteError.invalid
        }
        return prompt
    }

    @Test func promptPendingIsEmptyAndOnlyBulkCarriesPushes() async throws {
        let sink = Outbox(), source = try policy(sink)
        let scope = try F.scope()
        let hint: CloudJSONValue = ["type": "prompt-pending"]
        _ = try await source.receive(.init(scope: scope, lane: .control, frame: hint))
        let invalid: [CloudJSONValue] = [hint, ["type": "prompt-pending", "event": prompt()], ["type": "unknown"],
                                        ["type": "result", "id": "lost"], ["type": "event"]]
        for value in invalid {
            await #expect(throws: RemoteError.self) { _ = try await source.receive(.init(scope: scope, lane: .bulk, frame: value)) }
        }
        await #expect(throws: RemoteError.self) {
            _ = try await source.receive(.init(scope: scope, lane: .control, frame: invalid[1]))
        }
        for type in ["grant", "access", "handout", "preview"] {
            let frame: CloudJSONValue = ["type": .string(type)]
            _ = try await source.receive(.init(scope: scope, lane: .bulk, frame: frame))
            await #expect(throws: RemoteError.self) { _ = try await source.receive(.init(scope: scope, lane: .control, frame: frame)) }
        }
        let event = try pushed(F.text("go"))
        await #expect(throws: RemoteError.self) { _ = try await source.receive(.init(scope: scope, lane: .control, frame: event.frame)) }
        _ = try await source.receive(event)
        await #expect(throws: RemoteError.self) { _ = try await source.receive(event) }
        #expect(await sink.calls.isEmpty)
    }

    @Test func onlyTheCurrentPromptAndNamedOptionsCanBeAnswered() async throws {
        let sink = Outbox(), source = try policy(sink)
        let stale = try await shown(source, prompt())
        let current = try await shown(source, prompt(2), sequence: 2)
        let other = try await shown(policy(sink, grant: 2), prompt(2), grant: 2)
        let turn = try await shown(policy(sink), prompt(2, turn: F.chat))
        for item in [other, stale, turn] {
            await #expect(throws: RemoteError.self) { _ = try await source.answer(item, .option("yes")) }
        }
        for response: RemoteAnswer in [.option("unoffered-always"), .option("made-up"), .text("x"), .answers([]), .decision(.allow)] {
            await #expect(throws: RemoteError.self) { _ = try await source.answer(current, response) }
        }
        await #expect(throws: RemoteError.self) { _ = try await source.receive(pushed(prompt(3), sequence: 3, grant: 2)) }
        #expect(await sink.calls.isEmpty)
        _ = try await source.answer(current, .option("yes"))
        await #expect(throws: RemoteError.self) { _ = try await source.answer(current, .option("no")) }
        let next = try await shown(source, prompt(3), sequence: 3)
        _ = try await source.answer(next, .option("no"))
        let calls = await sink.calls
        #expect(calls.count == 2)
        #expect(calls.allSatisfy { $0.lane == .control && $0.type == .answer })
        #expect(calls.first?.params["answer"]?["resolverEpoch"] == 2)
        #expect(calls.first?.params["response"]?["optionId"] == "yes")
    }

    @Test func questionsBindChoicesKindAndGrant() async throws {
        let sink = Outbox(), source = try policy(sink)
        let question = try await shown(source, prompt(question: true))
        let invalid: [RemoteAnswer] = [.text("other"), .option("yes"), .decision(.deny), .answers([]),
            .answers([.init(choices: [0], text: "other")]), .answers([.init(choices: [0, 1])]),
            .answers([.init(choices: [0, 0])]), .answers([.init(choices: [2])])]
        for answer in invalid { await #expect(throws: RemoteError.self) { _ = try await source.answer(question, answer) } }
        let blocked = try policy(sink, catalog: F.catalog(["chats.agent"]))
        await #expect(throws: RemoteError.self) { _ = try await shown(blocked, prompt()) }
        #expect(await sink.calls.isEmpty)
        _ = try await source.answer(question, .answers([.init(choices: [1])]))
        #expect(await sink.calls.first?.lane == .control)
    }
}

extension RemoteRequestPolicyTests {
    @Test func anAnswerCannotBorrowAnotherLaneOrSurviveTheTurn() async throws {
        let sink = Outbox()
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let policy = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all), accepted: ["operation-catalog", "permission-options"]),
                                             current: { true }, identity: identity) { call in
            let sent = await sink.send(call)
            return RemoteReply(scope: sent.scope, lane: .bulk, frame: sent.frame)
        }
        let first = try await shown(policy, prompt())
        await #expect(throws: RemoteError.self) { _ = try await policy.answer(first, .option("no")) }
        await #expect(throws: RemoteError.self) { _ = try await policy.answer(first, .option("no")) }
        let second = try await shown(policy, prompt(2), sequence: 2)
        _ = try await policy.receive(pushed(["kind": "done", "workspaceId": .string(F.workspace), "chatId": .string(F.chat),
                                             "turnId": .string(F.turn), "stopReason": "end_turn"], sequence: 3))
        await #expect(throws: RemoteError.self) { _ = try await policy.answer(second, .option("yes")) }
        #expect(await sink.calls.count == 1)
    }

    @Test func aBulkEventAndAWindowShareOneBoundSource() async throws {
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let policy = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(window), accepted: ["operation-catalog"]),
                                             current: { true }, identity: identity) { call in
            try RemoteReply(call, result: F.read("start"))
        }
        let history = RemoteHistory(policy)
        _ = try await history.newest()
        guard case .event(let value, let sequence) = try await policy.receive(pushed(F.text("go"))) else { throw RemoteError.invalid }
        try await history.receive(value, from: F.scope(), sequence: sequence, at: 111)
        let live = try await history.snapshot()
        let row = try #require(live.rows[1])
        let words = try JSONDecoder().decode(CloudJSONValue.self, from: Data(row.payload.utf8))["text"]
        #expect(words == "Looking at the workspace.go")
    }

    @Test func revisionsAndTargetsAreCheckedBeforeDelivery() async throws {
        let sink = Outbox()
        let source = try policy(sink, catalog: ["operations": [
            ["operation": "git.diff", "state": "available", "revision": 2],
            ["operation": "AGENT_PROMPT", "state": "available", "revision": 6],
            ["operation": "chats.queue", "state": "available", "revision": 4]
        ]])
        for path in ["../file", ".git/config", "AUX.cmd", "/file", "dir//file", "dir/file:extra"] {
            await #expect(throws: RemoteError.self) { _ = try await source.request(.init(operation: "git.diff", params: ["path": .string(path)])) }
        }
        await #expect(throws: RemoteError.self) {
            _ = try await source.request(.init(operation: "AGENT_PROMPT", params: ["chatId": .string(F.chat), "prompt": "",
                                                                                  "attachments": [.string(F.turn)]]))
        }
        await #expect(throws: RemoteError.self) {
            _ = try await source.request(.init(operation: "chats.queue", params: ["chatId": .string(F.chat), "whole": .string(F.turn)]))
        }
        #expect(await sink.calls.isEmpty)
        _ = try await source.request(.init(operation: "git.diff", params: ["path": "dir/file"]))
        _ = try await source.request(.init(operation: "chats.queue", params: ["chatId": .string(F.chat), "includeReason": true]))
        #expect(await sink.calls.count == 2)
    }
}

extension RemoteRequestPolicyTests {
    @Test func approvalOptionsRequireExactASCII() async throws {
        let sink = Outbox(), source = try policy(sink)
        guard case .object(var event) = prompt() else { throw RemoteError.invalid }
        event["options"] = [["name": "Allow", "kind": "allow_once", "optionId": "K"]]
        let pending = try await shown(source, .object(event))
        await #expect(throws: RemoteError.self) { _ = try await source.answer(pending, .option("\u{212A}")) }
        #expect(await sink.calls.isEmpty)
        _ = try await source.answer(pending, .option("K"))
        #expect(await sink.calls.count == 1)
    }

    private func noteQuestion(several: Bool = false) throws -> CloudJSONValue {
        guard case .object(var event) = prompt(question: true) else { throw RemoteError.invalid }
        event["questions"] = [["prompt": "Pick", "choices": [["label": "First"], ["label": "Second"]],
                               "several": .bool(several), "other": true]]
        return .object(event)
    }

    @Test func singleChoiceAndNoteForEarlierHost() async throws {
        let sink = Outbox(), source = try policy(sink)
        let pending = try await shown(source, noteQuestion())
        _ = try await source.answer(pending, .answers([.init(choices: [1], text: "extra")]))
        let answer = await sink.calls.first?.params["response"]
        #expect(answer == ["answers": [["choices": [], "text": "Second, extra"]]])
    }
}

extension RemoteRequestPolicyTests {
    @Test func structuredPromptsRequireNegotiation() async throws {
        let sink = Outbox()
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all), accepted: ["operation-catalog"]),
                                             current: { true }, identity: identity) { await sink.send($0) }
        await #expect(throws: RemoteError.self) { _ = try await shown(source, prompt()) }
        await #expect(throws: RemoteError.self) { _ = try await shown(source, prompt(2, question: true), sequence: 2) }
        #expect(await sink.calls.isEmpty)
    }
}

extension RemoteRequestPolicyTests {
    @Test func anAnswerNeedsTheSameAgreementAsItsQuestion() throws {
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let choice = try RemotePrompt(scope: F.scope(), identity: identity, event: prompt())
        let question = try RemotePrompt(scope: F.scope(), identity: identity, event: prompt(question: true))
        for agreed in [false, true] {
            let capabilities = try RemoteCapabilities(catalog: F.catalog(all),
                accepted: agreed ? ["operation-catalog", "permission-options", "questions"] : ["operation-catalog"])
            #expect((try? choice.validate(.option("yes"), capabilities: capabilities)) == (agreed ? ["optionId": "yes"] : nil))
            #expect((try? question.validate(.answers([.init(choices: [1])]), capabilities: capabilities)) ==
                    (agreed ? ["answers": [["choices": [1]]]] : nil))
        }
    }
}

extension RemoteRequestPolicyTests {
    @Test(arguments: [false, true])
    func notesRemainSeparateWhenSupportedOrMultiple(several: Bool) async throws {
        let sink = Outbox()
        let source = try policy(sink, accepted: several ? ["operation-catalog", "questions"] : ["operation-catalog", "questions", "question-notes"])
        let pending = try await shown(source, noteQuestion(several: several))
        _ = try await source.answer(pending, .answers([.init(choices: [0], text: "extra")]))
        #expect(await sink.calls.first?.params["response"] == ["answers": [["choices": [0], "text": "extra"]]])
    }
}

extension RemoteRequestPolicyTests {
    @Test func authorityAndCatalogAreRequiredBeforeSending() async throws {
        let sink = Outbox()
        let restricted = try policy(sink, accepted: ["operation-catalog"])
        let absent = try policy(sink, accepted: ["authority"])
        for item in try requests() {
            guard let name = item["operation"]?.string, let params = item["params"] else { throw RemoteError.invalid }
            let request = try RemoteRequest(operation: name, params: params)
            await #expect(throws: RemoteError.self) { _ = try await absent.request(request) }
            switch request.operation {
            case .queue, .attachments, .attachment, .attach, .detach, .steer, .unqueue, .resume:
                await #expect(throws: RemoteError.self) { _ = try await restricted.request(request) }
            default: break
            }
        }
        #expect(await sink.calls.isEmpty)
    }

    @Test func aMessageWithItsOwnSettingsNeedsAuthority() async throws {
        let catalog: CloudJSONValue = ["operations": .array(["AGENT_PROMPT", "chats.attach"].map {
            ["operation": .string($0), "revision": 6, "state": "available"]
        })]
        let sink = Outbox()
        let agreed = try policy(sink, catalog: catalog), restricted = try policy(sink, catalog: catalog, accepted: ["operation-catalog"])
        func message(_ more: RemoteFields) throws -> RemoteRequest {
            try RemoteRequest(operation: "AGENT_PROMPT", params: .object(["chatId": .string(F.chat), "prompt": "go"].merging(more) { $1 }))
        }
        let own: [RemoteFields] = [["modelId": "opus"], ["modelId": .null], ["effort": "high"], ["effort": .null], ["speed": "fast"],
                                   ["attachments": [.string(F.turn)]]]
        for more in own {
            await #expect(throws: RemoteError.unavailable) { _ = try await restricted.request(message(more)) }
        }
        #expect(await sink.calls.isEmpty)
        _ = try await restricted.request(message([:]))
        #expect(await sink.calls.count == 1)
        for more in own { _ = try await agreed.request(message(more)) }
        #expect(await sink.calls.count == 1 + own.count)
    }

    @Test func partialCatalogAndReceiptLimits() async throws {
        let sink = Outbox()
        let source = try policy(sink, catalog: F.catalog(["chats.history"]))
        await #expect(throws: RemoteError.self) { _ = try await RemoteHistory(source).newest() }
        #expect(await sink.calls.isEmpty)
        let catalog: CloudJSONValue = ["operations": [["operation": "AGENT_PROMPT", "revision": 1, "state": "available", "receipt": "none"]]]
        let noReceipt = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: catalog,
            accepted: ["operation-catalog", "authority"]), current: { true }) { call in
            _ = await sink.send(call)
            return RemoteReply(scope: call.scope, lane: call.lane, frame: ["type": "result", "id": .string(call.id),
                "result": ["ok": true, "replayed": true, "result": [:]]])
        }
        let prompt = try RemoteRequest(operation: "AGENT_PROMPT", params: ["chatId": .string(F.chat), "prompt": "go"])
        await #expect(throws: RemoteError.invalid) { _ = try await noReceipt.request(prompt) }
        #expect(await sink.calls.count == 1)
    }

    @Test(arguments: ["allow_always", "allow_always_project", "reject_always"])
    func onlyExplicitPersistentChoicesAreAllowed(_ kind: String) async throws {
        let sink = Outbox(), source = try policy(sink)
        guard case .object(var event) = prompt() else { throw RemoteError.invalid }
        event["options"] = [["optionId": "offered", "name": "Choice", "kind": .string(kind)]]
        let shown = try await shown(source, .object(event))
        await #expect(throws: RemoteError.invalid) { _ = try await source.answer(shown, .option(kind)) }
        await #expect(throws: RemoteError.invalid) { _ = try await source.answer(shown, .decision(.allow)) }
        #expect(await sink.calls.isEmpty)
        let accepted = try await source.answer(shown, .option("offered"))
        #expect(accepted)
        #expect(await sink.calls.count == 1)
    }

    @Test func urgentCapacityLeavesPromptPending() async throws {
        let sink = Outbox(), source = try policy(sink)
        let pending = try await shown(source, prompt())
        await sink.hold()
        let cancel = try RemoteRequest(operation: "AGENT_CANCEL", params: ["chatId": .string(F.chat), "turnId": .string(F.turn)])
        let calls = (0..<256).map { _ in Task { try await source.request(cancel) } }
        while await sink.calls.count < 256 { await Task.yield() }
        await #expect(throws: RemoteError.unavailable) { _ = try await source.answer(pending, .option("no")) }
        #expect(await sink.calls.count == 256)
        await sink.release()
        for call in calls { _ = try await call.value }
        let answered = try await source.answer(pending, .option("no"))
        #expect(answered)
        #expect(await sink.calls.count == 257)
    }
}

private actor Replies {
    private var results: [CloudJSONValue?]
    private(set) var count = 0
    /// So many of the first messages never leave the phone.
    private let unsent: Int
    init(_ results: [CloudJSONValue?], unsent: Int = 0) {
        self.results = results
        self.unsent = unsent
    }

    /// Runs while the next message travels.
    private var meanwhile: (@Sendable () async throws -> Void)?
    func meanwhile(_ run: @escaping @Sendable () async throws -> Void) { meanwhile = run }

    func send(_ call: RemoteCall) async throws -> RemoteReply {
        count += 1
        let run = meanwhile
        meanwhile = nil
        try await run?()
        if count <= unsent { throw RemoteError.unsent }
        guard !results.isEmpty, let result = results.removeFirst() else { throw RemoteError.invalid }
        return RemoteReply(scope: call.scope, lane: call.lane, frame: ["type": "result", "id": .string(call.id), "result": result])
    }
}

extension RemoteRequestPolicyTests {
    @Test func anAnswerThatOneMessageCannotHoldIsNotSent() async throws {
        let sink = Outbox(), source = try policy(sink)
        guard case .object(var event) = prompt(question: true) else { throw RemoteError.invalid }
        event["questions"] = .array(Array(repeating: ["prompt": "Why", "choices": [], "several": false, "other": true], count: 4))
        let pending = try await shown(source, .object(event))
        func words(_ last: Int) -> [String] {
            // Three bytes each, and six for a control character, which JSON has to escape.
            [("\u{20AC}", 4096), ("\u{20AC}", 4096), ("\u{1}", 682), ("a", last)].map { String(repeating: $0, count: $1) }
        }
        func size(_ words: [String]) throws -> Int {
            let frame: CloudJSONValue = ["type": "answer", "id": .string(F.turn), "request": [
                "principal": ["hostId": .string(F.host), "profileId": .string(F.workspace), "controllerId": .string(F.turn), "grantEpoch": 1],
                "answer": pending.target, "response": ["answers": .array(words.map { ["choices": [], "text": .string($0)] })]]]
            return try JSONEncoder().encode(frame).count
        }
        func answer(_ last: Int) -> RemoteAnswer { .answers(words(last).map { .init(choices: [], text: $0) }) }
        // One encrypted record holds 32730 bytes, with the length in front of the message.
        let space = try 32_726 - size(words(0))
        #expect((1...4095).contains(space))
        await #expect(throws: RemoteError.tooLong) { _ = try await source.answer(pending, answer(space + 1)) }
        #expect(await sink.calls.isEmpty)
        let answered = try await source.answer(pending, answer(space))
        #expect(answered)
        #expect(await sink.calls.count == 1)
    }

    @Test func aRefusedAnswerCanBeGivenAgain() async throws {
        let refusals: [CloudJSONValue] = [["ok": false, "reason": "directory-expired"], ["ok": false, "reason": "remote-access-paused"],
                                          ["ok": false, "reason": "failed", "error": "Try again"]]
        let sink = Replies(refusals + [["ok": true, "result": ["answered": true]]])
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all),
            accepted: ["operation-catalog", "permission-options"]), current: { true }, identity: identity) { try await sink.send($0) }
        let pending = try await shown(source, prompt())
        await #expect(throws: RemoteError.directoryExpired) { _ = try await source.answer(pending, .option("yes")) }
        for _ in 0..<2 { await #expect(throws: RemoteError.refused) { _ = try await source.answer(pending, .option("yes")) } }
        #expect(await sink.count == 3)
        let answered = try await source.answer(pending, .option("no"))
        #expect(answered)
        await #expect(throws: RemoteError.stale) { _ = try await source.answer(pending, .option("no")) }
        #expect(await sink.count == 4)
    }

    @Test func anAnswerThatNeverLeftCanBeGivenAgain() async throws {
        let sink = Replies([["ok": true, "result": ["answered": true]]], unsent: 2), connection = TestClock(1)
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        // The third time the connection ends after the answer was checked and before it is sent.
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all),
            accepted: ["operation-catalog", "permission-options"]), current: { connection.value > 0 }, identity: identity,
            nextID: {
                if connection.value == 2 { connection.value = 0 }
                return UUID().uuidString.lowercased()
            }) { try await sink.send($0) }
        let pending = try await shown(source, prompt())
        for _ in 0..<2 { await #expect(throws: RemoteError.unsent) { _ = try await source.answer(pending, .option("yes")) } }
        #expect(await sink.count == 2)
        connection.value = 2
        await #expect(throws: RemoteError.stale) { _ = try await source.answer(pending, .option("yes")) }
        #expect(await sink.count == 2)
        connection.value = 1
        let answered = try await source.answer(pending, .option("no"))
        #expect(answered)
        await #expect(throws: RemoteError.stale) { _ = try await source.answer(pending, .option("no")) }
        #expect(await sink.count == 3)
    }

    @Test(arguments: ["wrong-request", "expired"])
    func aQuestionThatIsOverIsNotOfferedAgain(_ reason: String) async throws {
        let sink = Replies([["ok": false, "reason": .string(reason)], ["ok": true, "result": ["answered": true]]])
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all),
            accepted: ["operation-catalog", "permission-options"]), current: { true }, identity: identity) { try await sink.send($0) }
        let pending = try await shown(source, prompt())
        await #expect(throws: RemoteError.over) { _ = try await source.answer(pending, .option("yes")) }
        await #expect(throws: RemoteError.stale) { _ = try await source.answer(pending, .option("no")) }
        await #expect(throws: RemoteError.stale) { _ = try await shown(source, prompt(), sequence: 2) }
        #expect(await sink.count == 1)
        let next = try await shown(source, prompt(2), sequence: 3)
        let answered = try await source.answer(next, .option("no"))
        #expect(answered)
    }

    @Test(arguments: [false, true])
    func aNewerQuestionOutlivesTheRefusalOfTheOldOne(answeredMeanwhile: Bool) async throws {
        let refusal: CloudJSONValue = ["ok": false, "reason": "failed"], done: CloudJSONValue = ["ok": true, "result": ["answered": true]]
        let sink = Replies(answeredMeanwhile ? [done, refusal] : [refusal, done])
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all),
            accepted: ["operation-catalog", "permission-options"]), current: { true }, identity: identity) { try await sink.send($0) }
        let old = try await shown(source, prompt()), newer = try RemotePrompt(scope: F.scope(), identity: identity, event: prompt(2))
        await sink.meanwhile {
            _ = try await shown(source, prompt(2), sequence: 2)
            if answeredMeanwhile { _ = try await source.answer(newer, .option("no")) }
        }
        await #expect(throws: RemoteError.refused) { _ = try await source.answer(old, .option("yes")) }
        await #expect(throws: RemoteError.stale) { _ = try await source.answer(old, .option("yes")) }
        if answeredMeanwhile { await #expect(throws: RemoteError.stale) { _ = try await source.answer(newer, .option("no")) } }
        else { _ = try await source.answer(newer, .option("no")) }
        #expect(await sink.count == 2)
    }

    @Test func anAnswerWithoutAReplyOrStillTravelingIsNotRepeated() async throws {
        let silent = Replies([nil, ["ok": "maybe"], ["ok": false, "reason": "failed", "extra": true]])
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all),
            accepted: ["operation-catalog", "permission-options"]), current: { true }, identity: identity) { try await silent.send($0) }
        for epoch in 1...3 {
            let pending = try await shown(source, prompt(epoch), sequence: epoch)
            await #expect(throws: RemoteError.self) { _ = try await source.answer(pending, .option("yes")) }
            await #expect(throws: RemoteError.stale) { _ = try await source.answer(pending, .option("yes")) }
            #expect(await silent.count == epoch)
        }
        let sink = Outbox(), other = try policy(sink)
        let pending = try await shown(other, prompt())
        await sink.hold()
        let first = Task { try await other.answer(pending, .option("yes")) }
        while await sink.calls.isEmpty { await Task.yield() }
        await #expect(throws: RemoteError.stale) { _ = try await other.answer(pending, .option("yes")) }
        await sink.release()
        let answered = try await first.value
        #expect(answered)
        #expect(await sink.calls.count == 1)
    }
}

extension RemoteRequestPolicyTests {
    @Test func anAnswerNobodyWaitsForAnyMoreIsIgnored() async throws {
        let sink = Outbox(), source = try policy(sink), scope = try F.scope()
        let result: CloudJSONValue = ["type": "result", "id": "left", "result": ["ok": true, "result": ["chatId": .string(F.chat)]]]
        for lane in [RemoteLane.bulk, .control] { _ = try await source.receive(.init(scope: scope, lane: lane, frame: result)) }
        let broken: [CloudJSONValue] = [["type": "result", "result": ["ok": true]], ["type": "result", "id": "left"],
                                        ["type": "result", "id": "left", "result": ["ok": true], "extra": 1]]
        for lane in [RemoteLane.bulk, .control] {
            for frame in broken { await #expect(throws: RemoteError.invalid) { _ = try await source.receive(.init(scope: scope, lane: lane, frame: frame)) } }
        }
        await #expect(throws: RemoteError.stale) { _ = try await source.receive(.init(scope: F.scope(hostID: F.turn), lane: .bulk, frame: result)) }
        // What comes next counts as before.
        _ = try await source.receive(pushed(F.text("go")))
        #expect(await sink.calls.isEmpty)
    }

    @Test func thePhonesClockEndsNoQuestion() async throws {
        // Its time is long over by any clock that is right. Only the computer can say so.
        let sink = Replies([["ok": true, "result": ["answered": true]], ["ok": false, "reason": "expired"]])
        let identity = try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat)
        let source = try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(all),
            accepted: ["operation-catalog", "permission-options"]), current: { true }, identity: identity) { try await sink.send($0) }
        let first = try await shown(source, prompt())
        #expect(first.expiresAt == 200)
        #expect(try await source.answer(first, .option("yes")))
        let late = try await shown(source, prompt(2), sequence: 2)
        await #expect(throws: RemoteError.over) { _ = try await source.answer(late, .option("yes")) }
        #expect(await sink.count == 2)
    }
}
