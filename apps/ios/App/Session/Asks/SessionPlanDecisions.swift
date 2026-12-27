import Foundation
import Observation
import ZerosCore

/// Codex records the plan, but the decision is local to the person using this phone.
@MainActor @Observable
final class SessionPlanDecisions {
    enum Choice: Codable, Equatable {
        case sending(String), approved, rejected, handedOff
    }

    private let settings: UserDefaults
    private let key: String
    private var choices: [String: Choice] {
        didSet { settings.set(try? JSONEncoder().encode(choices), forKey: key) }
    }

    init(_ chat: ChatCacheKey, settings: UserDefaults = .standard) {
        self.settings = settings
        let workspace = chat.workspace, account = workspace.account
        let parts = [account.environment, account.accountID, workspace.organizationID, workspace.workspaceID, chat.chatID]
        key = "session.planDecisions." + parts.map { "\($0.utf8.count):\($0)" }.joined()
        choices = settings.data(forKey: key).flatMap { try? JSONDecoder().decode([String: Choice].self, from: $0) } ?? [:]
    }

    func keep(_ choice: Choice, for plan: String) { choices[plan] = choice }

    /// Only a receipt for the exact go-ahead can confirm it, including after a retry.
    func accepted(_ message: String) {
        guard let plan = choices.first(where: { $0.value == .sending(message) })?.key else { return }
        keep(.approved, for: plan)
    }

    func approved(_ plan: String) -> Bool? {
        switch choices[plan] {
        case .approved: true
        case .rejected: false
        default: nil
        }
    }

    func closed(_ plan: String) -> Bool { approved(plan) != nil || choices[plan] == .handedOff }
}
