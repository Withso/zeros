import Foundation
import Observation
import ZerosCore

/// A tool hint belongs to this chat. A plan cycle belongs to the paying account across its chats.
@MainActor @Observable
final class SessionCardHints {
    private let settings: UserDefaults
    private let tools: String
    private let cycles: String
    private(set) var warning: SessionTrouble?
    private var reset: Int?

    private static func prefix(_ account: ChatCacheKey.Account) -> String {
        "session.hints." + key([account.environment, account.accountID])
    }

    private static func key(_ parts: [String]) -> String { parts.map { "\($0.utf8.count):\($0)" }.joined() }

    init(_ chat: ChatCacheKey, settings: UserDefaults) {
        self.settings = settings
        let workspace = chat.workspace, prefix = Self.prefix(workspace.account)
        tools = prefix + Self.key([workspace.organizationID, workspace.workspaceID, chat.chatID])
        cycles = prefix + "cycles"
    }

    static func clear(_ account: ChatCacheKey.Account, settings: UserDefaults = .standard) {
        let prefix = Self.prefix(account)
        for key in settings.dictionaryRepresentation().keys where key.hasPrefix(prefix) { settings.removeObject(forKey: key) }
    }

    var closedTools: Set<String> { Set(settings.stringArray(forKey: tools) ?? []) }

    func close(_ card: SessionTrouble) {
        switch card.kind {
        case .toolSignIn where !card.id.hasSuffix("-wait"):
            settings.set(Array(closedTools.union([card.id])), forKey: tools)
        case .planUsage where card.id == warning?.id:
            var closed = settings.dictionary(forKey: cycles) as? [String: Int] ?? [:]
            closed[card.id] = reset
            settings.set(closed, forKey: cycles)
            warning = nil
        default: break
        }
    }

    /// A missing balance, cycle or reset is unknown. A full window retires the hint even if a later reading dips.
    @discardableResult func update(_ usage: CloudAgentOptions.Usage?, now: Date = Date()) -> TimeInterval? {
        warning = nil
        guard let usage, let windows = usage.windows else { return nil }
        let time = Int(now.timeIntervalSince1970 * 1000)
        let saved = settings.dictionary(forKey: cycles) as? [String: Int] ?? [:]
        var closed = saved.filter { $0.value > time }
        var highest = 0.0
        var expires: Int?
        for window in windows where window.id == "five-hour" || window.id == "weekly" {
            guard let cycle = window.cycleId, !cycle.isEmpty, let until = window.resetsAt, until > time,
                  let used = window.usedPercent, used >= 90, used <= 100 else { continue }
            let id = "usage-" + Self.key([usage.provider, window.id, cycle])
            if used == 100 { closed[id] = until }
            guard window.observedAt <= time + 60_000 else { continue }
            let freshUntil = min(until, window.observedAt + 300_000)
            guard closed[id] == nil, used > highest, freshUntil > time else { continue }
            warning = SessionTrouble(id: id, kind: .planUsage(percent: Int(used), weekly: window.id == "weekly"))
            highest = used
            reset = until
            expires = freshUntil
        }
        if closed != saved { settings.set(closed, forKey: cycles) }
        return expires.map { Double($0 - time) / 1000 }
    }
}
