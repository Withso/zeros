import Foundation

extension RemotePrompt {
    /// How a computer names a command: by its kind, or by the agent's tool.
    private static let commands: Set<String> = ["Run command", "Bash"]

    /// The approval as Cloud's card takes it. A computer says what it is about as "<action>: <what>", then one line for
    /// each detail. Its choices stay its own. It keeps the lasting ones itself, so `remembers` is false: no allowance of
    /// this phone can come from one, or answer one. Nil for a question.
    var approval: LiveApproval? {
        guard event["kind"] == "permission", let title = event["title"]?.string else { return nil }
        let lines = title.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false).map { String($0) }
        let first = lines.first ?? "", cut = first.range(of: ": ")
        let action = cut.map { String(first[..<$0.lowerBound]) } ?? first, what = cut.map { String(first[$0.upperBound...]) }
        let isCommand = Self.commands.contains(action)
        let choices = event["options"]?.array?.map { choice in
            LiveApproval.Option(id: choice["optionId"]?.string ?? "", name: choice["name"]?.string ?? "",
                                kind: choice["kind"]?.string.flatMap(LiveApproval.Kind.init))
        }
        return LiveApproval(id: id, chatId: scope.chatID, executionId: turnID, title: action, detail: what,
                            isCommand: isCommand && what != nil, options: choices ?? Self.onceOnly,
                            call: .init(id: id, title: action, kind: isCommand ? "execute" : "other",
                                        input: what.map { [isCommand ? "command" : "file_path": .string($0)] } ?? [:]),
                            facts: lines.dropFirst().filter { !$0.allSatisfy(\.isWhitespace) },
                            everyTime: choices == nil, remembers: false)
    }

    /// A computer that names no choices takes yes or no, for once. The card has its own words for these two.
    private static let onceOnly: [LiveApproval.Option] = [(RemoteAnswer.Decision.allow, LiveApproval.Kind.allowOnce), (.deny, .rejectOnce)]
        .map { .init(id: $0.rawValue, name: $0.rawValue, kind: $1) }

    /// What a choice of the card is for the computer.
    func answer(_ choice: LiveApproval.Option) throws -> RemoteAnswer {
        guard event["options"] == nil else { return .option(choice.id) }
        guard let decision = RemoteAnswer.Decision(rawValue: choice.id) else { throw RemoteError.invalid }
        return .decision(decision)
    }
}
