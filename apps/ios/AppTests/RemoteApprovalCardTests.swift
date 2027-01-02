import Testing
@testable import ZerosCore
@testable import Zeros

/// A computer's approval on Cloud's card, and beside the phone's own memory of "Allow for this chat".
@MainActor struct RemoteApprovalCardTests {
    private let once: [CloudJSONValue] = [["optionId": "once", "name": "Yes", "kind": "allow_once"], ["optionId": "no", "name": "No", "kind": "reject_once"]]

    private func approval(_ options: [CloudJSONValue]?, title: String = "Bash: npm test") throws -> LiveApproval {
        func id(_ number: Int) -> String { "00000000-0000-4000-8000-00000000000\(number)" }
        var event: [String: CloudJSONValue] = ["kind": "permission", "workspaceId": .string(id(2)), "chatId": .string(id(3)), "turnId": .string(id(4)),
            "requestId": .string(id(5)), "resolverEpoch": 1, "expiresAt": 9_000, "title": .string(title)]
        event["options"] = options.map(CloudJSONValue.array)
        let prompt = try RemotePrompt(scope: RemoteScope(hostID: id(1), workspaceID: id(2), chatID: id(3), generation: 1),
                                      identity: RemoteIdentity(profileID: id(6), controllerID: id(7), grantEpoch: 1, bootID: id(8)), event: .object(event))
        return try #require(prompt.approval)
    }

    @Test func theCardOffersWhatTheComputerNames() throws {
        let face = SessionApprovalFace(try approval([once[0], ["optionId": "chat", "name": "Allow this command for this chat", "kind": "allow_always"],
            ["optionId": "project", "name": "Allow “npm test” in this project", "kind": "allow_always_project"], once[1],
            ["optionId": "never", "name": "Never in this project", "kind": "reject_always"]]))
        #expect(face.subject == .box("npm test") && face.own.isEmpty)
        #expect(face.allow?.option.id == "once" && face.deny?.option.id == "no" && face.deny?.name == nil)
        #expect(face.ways.map(\.kind) == [.project("Allow “npm test” in this project")])
        #expect(face.rules.map(\.id) == ["chat", "never"] && face.rules.allSatisfy { $0.kind == .other })
        #expect(face.rules.map(\.option.name) == ["Allow this command for this chat", "Never in this project"])
    }

    @Test(arguments: [false, true])
    func anApprovalForOnceOffersNothingLonger(named: Bool) throws {
        let face = SessionApprovalFace(try approval(named ? once : nil, title: "Edit file: src/prices.ts\nIn: apps/ios"))
        #expect(face.allow != nil && face.deny != nil && face.ways.isEmpty && face.rules.isEmpty && face.own.isEmpty)
        #expect(face.subject == .box("src/prices.ts") && face.facts == ["In: apps/ios"])
    }

    @Test func thisPhoneKeepsNoRuleForAComputer() throws {
        let options = once + [["optionId": "chat", "name": "Allow this command for this chat", "kind": "allow_always"]]
        let theirs = try approval(options)
        let cloud = LiveApproval(id: theirs.id, chatId: theirs.chatId, executionId: theirs.executionId, title: theirs.title, options: theirs.options, call: theirs.call)
        for agent in ["claude", "cursor", "codex"] { #expect(ChatAllowances.Rule(theirs, agent: agent) == nil) }
        #expect(ChatAllowances.Rule(cloud, agent: "claude")?.allowance.option(for: theirs) == nil)
        #expect(ChatAllowances.Rule(cloud, agent: "claude")?.allowance.option(for: cloud)?.id == "chat")
    }
}
