import Foundation

/// The Mac sidebar's agent status (sidebar-view-model.ts agentStatusOf), from the same server data.
public enum WorkspaceAgentStatus: String, CaseIterable, Sendable {
    case needsYou, working, idle

    public static func of(machineFailed: Bool, setupFailed: Bool, live: some Sequence<AccountStreamLiveState>, unread: Bool) -> Self {
        if machineFailed || setupFailed { return .needsYou }
        var working = false
        for state in live {
            if state == .waiting { return .needsYou }
            if state == .working { working = true }
        }
        if working { return .working }
        return unread ? .needsYou : .idle
    }
}

public enum WorkspaceSmartList: String, CaseIterable, Hashable, Codable, Sendable {
    case all, needsYou, working, idle

    public func includes(_ status: WorkspaceAgentStatus) -> Bool {
        switch self {
        case .all: true
        case .needsYou: status == .needsYou
        case .working: status == .working
        case .idle: status == .idle
        }
    }

    public func count(_ statuses: some Sequence<WorkspaceAgentStatus>) -> Int {
        statuses.reduce(0) { $0 + (includes($1) ? 1 : 0) }
    }
}

/// A workspace whose agent finished while it was off screen, kept until it is opened, as on the Mac.
public struct WorkspaceUnread: Sendable {
    private var working: [String: Bool] = [:]
    private var unread: Set<String> = []

    public init() {}

    public func contains(_ workspace: String) -> Bool { unread.contains(workspace) }

    public mutating func observe(workspace: String, working now: Bool, onScreen: Bool) {
        let before = working.updateValue(now, forKey: workspace)
        if before == true, !now, !onScreen { unread.insert(workspace) }
        if now || onScreen { unread.remove(workspace) }
    }

    public mutating func read(_ workspace: String) { unread.remove(workspace) }

    public mutating func forget(_ workspace: String) {
        working[workspace] = nil
        unread.remove(workspace)
    }
}

extension CloudWorkspaceDocument {
    public var machineFailed: Bool {
        if case .known(.failed) = state { return true }
        return false
    }

    public var setupFailed: Bool { setup?.state == "failed" }
}
