import ZerosCore

/// In memory for the signed-in organization. Keeping a rule never keeps the chat or its socket alive.
@MainActor final class ChatAllowances {
    struct Rule: Hashable {
        let allowance: LiveAllowance
        let agent: String
        let server, tool, account: String?

        init?(_ approval: LiveApproval, agent: String) {
            guard agent != "codex", !approval.redactedCommand, let allowance = LiveAllowance(approval) else { return nil }
            self.allowance = allowance
            self.agent = agent
            server = approval.tool?.server
            tool = approval.tool?.tool
            account = approval.tool?.account
        }
    }

    struct Request: Hashable {
        let execution, id: String
        init(_ approval: LiveApproval) {
            execution = approval.executionId
            id = approval.id
        }
    }

    /// Only choices travel between visits to an organization. Connections and access checks belong to each visit.
    struct Choices {
        var rules: [ChatCacheKey: Set<Rule>] = [:]
        var manual: [ChatCacheKey: [Request: String]] = [:]
    }
    var choices = Choices()
    var mayUse: @MainActor (ChatCacheKey) -> Bool = { _ in true }

    func remember(_ rule: Rule, in chat: ChatCacheKey) { choices.rules[chat, default: []].insert(rule) }

    func contains(_ rule: Rule, in chat: ChatCacheKey) -> Bool { choices.rules[chat]?.contains(rule) == true }

    func manual(_ approval: LiveApproval, in chat: ChatCacheKey) -> String? {
        choices.manual[chat]?[Request(approval)]
    }

    func keep(_ option: String?, for approval: LiveApproval, in chat: ChatCacheKey) {
        choices.manual[chat, default: [:]][Request(approval)] = option
        if choices.manual[chat]?.isEmpty == true { choices.manual[chat] = nil }
    }

    func forget(_ chat: ChatCacheKey) {
        choices.rules[chat] = nil
        choices.manual[chat] = nil
    }

    func forget(_ workspace: ChatCacheKey.Workspace) {
        for key in Set(choices.rules.keys).union(choices.manual.keys) where key.workspace.account == workspace.account &&
            key.workspace.workspaceID.lowercased() == workspace.workspaceID.lowercased() { forget(key) }
    }

    func forgetAll() { choices = Choices() }
}

nonisolated extension LiveApproval {
    var redactedCommand: Bool {
        guard isCommand || call.kind == "execute" || call.title.lowercased() == "bash" else { return false }
        return [detail, text, call.title].contains { $0?.contains("[redacted]") == true }
    }
}
