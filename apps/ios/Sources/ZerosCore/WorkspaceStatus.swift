import Foundation

/// The Mac sidebar's agent status (sidebar-view-model.ts agentStatusOf), from the same server data.
public enum WorkspaceAgentStatus: String, Codable, CaseIterable, Sendable {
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

/// Workspaces whose agent finished while they were off screen, kept until they are opened, as on the Mac. The chats at
/// work are kept beside them, so a finish that happened while nothing was heard counts once the workspace is heard of
/// again.
public struct WorkspaceUnread: Codable, Equatable, Sendable {
    /// The Mac's bound: the most recent finishes stay.
    public static let limit = 256
    private var atWork: [String: Set<String>] = [:]
    /// Oldest first.
    private var unread: [String] = []

    public init() {}

    public func contains(_ workspace: String) -> Bool { unread.contains(workspace) }

    /// What a workspace's chats are at now: every chat that is not idle. A turn that a Stop ends is not a finish, and
    /// one parked on the user, or with a message waiting behind it, hasn't finished.
    public mutating func observe(workspace: String, chats: [String: AccountStreamLiveState], onScreen: Bool) {
        let before = atWork[workspace] ?? []
        let running = Set(chats.filter { $0.value == .working || $0.value == .waiting }.keys)
        let now = running.union(before.filter { chats[$0] == .queued })
        atWork[workspace] = now.isEmpty ? nil : now
        if onScreen { return read(workspace) }
        if before.subtracting(now).contains(where: { chats[$0] != .stopping }) { mark(workspace) }
    }

    public mutating func read(_ workspace: String) { unread.removeAll { $0 == workspace } }

    public mutating func forget(_ workspace: String) {
        atWork[workspace] = nil
        read(workspace)
    }

    /// Adds what an earlier launch kept. What this launch has heard already is newer, so it ends the work kept before.
    public mutating func restore(_ saved: WorkspaceUnread, heard: [String: [String: AccountStreamLiveState]],
                                 onScreen: String?) {
        var next = saved
        for workspace in unread { next.mark(workspace) }
        for (workspace, chats) in heard { next.observe(workspace: workspace, chats: chats, onScreen: workspace == onScreen) }
        if let onScreen { next.read(onScreen) }
        self = next
    }

    private mutating func mark(_ workspace: String) {
        read(workspace)
        unread.append(workspace)
        if unread.count > Self.limit { unread.removeFirst(unread.count - Self.limit) }
    }
}

extension CloudWorkspaceDocument {
    public var machineFailed: Bool {
        if case .known(.failed) = state { return true }
        return false
    }

    /// Nothing runs on a machine that is stopped or on its way there.
    public var machineAtRest: Bool { state == .known(.stopped) || state == .known(.stopping) }

    public var setupFailed: Bool { setup?.state == "failed" }
}
