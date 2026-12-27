import ZerosCore

/// In memory for the signed-in organization. Keeping a rule never keeps the chat or its socket alive.
@MainActor final class ChatAllowances {
    struct Rule: Hashable {
        let allowance: LiveAllowance
        let agent: String
        let server, tool, account: String?

        init?(_ approval: LiveApproval, agent: String) {
            guard agent != "codex", let allowance = LiveAllowance(approval) else { return nil }
            self.allowance = allowance
            self.agent = agent
            server = approval.tool?.server
            tool = approval.tool?.tool
            account = approval.tool?.account
        }
    }

    private var rules: [ChatCacheKey: Set<Rule>] = [:]
    var mayUse: @MainActor (ChatCacheKey) -> Bool = { _ in true }

    func remember(_ rule: Rule, in chat: ChatCacheKey) { rules[chat, default: []].insert(rule) }

    func contains(_ rule: Rule, in chat: ChatCacheKey) -> Bool { rules[chat]?.contains(rule) == true }

    func forget(_ chat: ChatCacheKey) { rules[chat] = nil }

    func forget(_ workspace: ChatCacheKey.Workspace) {
        rules = rules.filter { $0.key.workspace.account != workspace.account ||
            $0.key.workspace.workspaceID.lowercased() != workspace.workspaceID.lowercased() }
    }

    func forgetAll() { rules.removeAll() }
}
