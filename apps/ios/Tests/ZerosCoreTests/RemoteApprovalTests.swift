import Foundation
import Testing
@testable import ZerosCore

private typealias F = HistoryFixture
private typealias Value = CloudJSONValue

private actor Computer {
    private(set) var responses = [Value]()
    private var results: [Value]
    init(_ results: [Value] = []) { self.results = results }

    func take(_ call: RemoteCall) -> RemoteReply {
        responses.append(call.params["response"] ?? .null)
        let result = results.isEmpty ? ["ok": true, "result": ["answered": true]] : results.removeFirst()
        return RemoteReply(scope: call.scope, lane: call.lane, frame: ["type": "result", "id": .string(call.id), "result": result])
    }
}

private extension StringProtocol {
    /// Two words can count as the same to Swift and still be written differently.
    func isWritten(_ other: some StringProtocol) -> Bool { utf8.elementsEqual(other.utf8) }
}

/// A computer's approval on the card that Cloud already has.
struct RemoteApprovalTests {
    private static let once: [Value] = [["optionId": "once", "name": "Yes", "kind": "allow_once"], ["optionId": "no", "name": "No", "kind": "reject_once"]]
    private static let lasting: [Value] = [
        once[0], ["optionId": "project", "name": "Allow commands that start with “npm run” in this project", "kind": "allow_always_project"],
        ["optionId": "Chat:rule-1", "name": .string("Allow this command for this chat " + String(repeating: "e\u{301}", count: 100)), "kind": "allow_always"],
        once[1], ["optionId": "never", "name": "Never in this project", "kind": "reject_always"]
    ]

    private func event(_ options: [Value]?, title: String = "Bash: npm test", request: Int = 1, epoch: Int = 1) -> Value {
        var event: RemoteFields = ["kind": "permission", "workspaceId": .string(F.workspace), "chatId": .string(F.chat), "turnId": .string(F.turn),
            "requestId": .string("00000000-0000-4000-8000-00000000010\(request)"), "resolverEpoch": .integer(Int64(epoch)), "expiresAt": 9_000, "title": .string(title)]
        event["options"] = options.map(Value.array)
        return .object(event)
    }

    private func identity() throws -> RemoteIdentity { try RemoteIdentity(profileID: F.workspace, controllerID: F.turn, grantEpoch: 1, bootID: F.chat) }

    private func approval(_ options: [Value]?, title: String = "Bash: npm test") throws -> LiveApproval {
        try #require(try RemotePrompt(scope: F.scope(), identity: identity(), event: event(options, title: title)).approval)
    }

    private func policy(_ computer: Computer) throws -> RemoteRequestPolicy {
        try RemoteRequestPolicy(scope: F.scope(), capabilities: .init(catalog: F.catalog(["AGENT_PROMPT"]), accepted: ["operation-catalog", "authority", "permission-options"]),
                                current: { true }, identity: identity()) { await computer.take($0) }
    }

    private func offer(_ source: RemoteRequestPolicy, _ event: Value, sequence: Int) async throws -> RemotePrompt {
        let cursor: Value = ["hostId": .string(F.host), "profileId": .string(F.workspace), "controllerId": .string(F.turn), "grantEpoch": 1,
                             "bootId": .string(F.chat), "sequence": .integer(Int64(sequence))]
        let reply = try RemoteReply(scope: F.scope(), lane: .bulk, frame: ["type": "event", "cursor": cursor, "event": event])
        guard case .prompt(let prompt) = try await source.receive(reply) else { throw RemoteError.invalid }
        return prompt
    }

    @Test func everyChoiceIsTheComputersOwn() throws {
        for (count, named) in [(5, Self.lasting), (2, Self.once)] {
            let shown = try approval(named).options
            #expect(shown.count == count)
            for (option, value) in zip(shown, named) {
                #expect(option.id.isWritten(value["optionId"]?.string ?? "-") && option.name.isWritten(value["name"]?.string ?? "-"))
                #expect(option.kind?.rawValue == value["kind"]?.string)
            }
        }
        let all = try approval(Self.lasting), few = try approval(Self.once)
        #expect(all.offered.map(\.kind) == [.allowAlwaysProject, .allowAlways, .rejectAlways] && all.allowOnce?.id == "once" && all.deny?.id == "no")
        #expect(few.offered.isEmpty && few.allowOnce?.name == "Yes" && few.deny?.name == "No")
        #expect(all.unknown.isEmpty && few.unknown.isEmpty)
    }

    /// The computer keeps what lasts. An allowance of this phone neither comes from its approval nor answers it.
    @Test func thisPhoneRemembersNothing() throws {
        let theirs = try approval(Self.lasting)
        let cloud = LiveApproval(id: theirs.id, chatId: theirs.chatId, executionId: theirs.executionId, title: theirs.title, options: theirs.options, call: theirs.call)
        let allowance = try #require(LiveAllowance(cloud))
        #expect(allowance.option(for: cloud)?.kind == .allowAlways)
        #expect(LiveAllowance(theirs) == nil && allowance.option(for: theirs) == nil)
        #expect(try LiveAllowance(approval(Self.once)) == nil && LiveAllowance(approval(nil)) == nil)
    }

    @Test(arguments: [
        ("Bash: npm test", "Bash", "npm test", true, []),
        ("Run command: git log --format=\"a: b\"\nIn: apps/ios\n  \nNetwork: example.com", "Run command", "git log --format=\"a: b\"", true, ["In: apps/ios", "Network: example.com"]),
        ("Edit file: src/prices.ts", "Edit file", "src/prices.ts", false, []),
        ("Bash", "Bash", nil, false, []), ("", "", nil, false, [])
    ] as [(String, String, String?, Bool, [String])])
    func theActionReadsLikeInTheDesktopApp(title: String, action: String, what: String?, isCommand: Bool, facts: [String]) throws {
        let shown = try approval(Self.once, title: title)
        #expect(shown.title == action && shown.call.title == action && shown.detail == what && shown.isCommand == isCommand && shown.facts == facts)
        #expect(shown.call.input == (what.map { [isCommand ? "command" : "file_path": .string($0)] } ?? [:]))
        #expect(shown.call.kind == (["Bash", "Run command"].contains(action) ? "execute" : "other") && shown.plan == nil)
        #expect(shown.chatId == F.chat && shown.executionId == F.turn)
    }

    @Test func withoutChoicesItIsYesOrNoForOnce() async throws {
        let computer = Computer(), source = try policy(computer)
        for (number, kind) in [(1, LiveApproval.Kind.allowOnce), (2, .rejectOnce)] {
            let prompt = try await offer(source, event(nil, request: number), sequence: number), shown = try #require(prompt.approval)
            #expect(shown.options.map(\.kind) == [.allowOnce, .rejectOnce] && shown.everyTime && shown.offered.isEmpty)
            let choice = try #require(shown.options.first { $0.kind == kind })
            #expect(try await source.answer(prompt, prompt.answer(choice)))
            #expect(throws: RemoteError.invalid) { try prompt.answer(.init(id: "chat", name: "", kind: .allowAlways)) }
        }
        #expect(await computer.responses == [["decision": "allow"], ["decision": "deny"]])
    }

    @Test func aQuestionIsNoApproval() throws {
        guard case .object(var fields) = event(nil) else { throw RemoteError.invalid }
        fields["title"] = nil
        fields["kind"] = "question"
        fields["prompt"] = "Which one?"
        #expect(try RemotePrompt(scope: F.scope(), identity: identity(), event: .object(fields)).approval == nil)
    }

    /// A device's rights can change while the card is open. Then the computer refuses what lasts, and the card stays.
    @Test func aRefusedLastingChoiceLeavesTheOthers() async throws {
        let computer = Computer([["ok": false, "reason": "full-terminal-required"]]), source = try policy(computer)
        let prompt = try await offer(source, event(Self.lasting), sequence: 1), shown = try #require(prompt.approval)
        let chat = try #require(shown.options.first { $0.kind == .allowAlways }), once = try #require(shown.allowOnce)
        await #expect(throws: RemoteError.refused) { _ = try await source.answer(prompt, prompt.answer(chat)) }
        #expect(prompt.approval == shown)
        #expect(try await source.answer(prompt, prompt.answer(once)))
        let sent = await computer.responses
        #expect(sent.count == 2 && sent[1] == ["optionId": "once"])
        #expect(sent[0]["optionId"]?.string?.isWritten("Chat:rule-1") == true)
    }

    /// Whether it asks again is for the computer to say. If it does, the person answers.
    @Test func theNextApprovalIsAskedAgain() async throws {
        let computer = Computer(), source = try policy(computer)
        let first = try await offer(source, event(Self.lasting), sequence: 1), shown = try #require(first.approval)
        #expect(try await source.answer(first, first.answer(#require(shown.options.first { $0.kind == .allowAlways }))))
        let second = try await offer(source, event(Self.lasting, request: 2), sequence: 2), next = try #require(second.approval)
        #expect(await computer.responses.count == 1)
        #expect(next.options == shown.options && LiveAllowance(next) == nil)
        #expect(try await source.answer(second, second.answer(#require(next.deny))))
        #expect(await computer.responses.last == ["optionId": "no"])
    }
}
