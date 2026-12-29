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
    /// The chats among them that finished while another one was on screen. Nil in a copy an earlier version kept.
    private var chats: [String: Set<String>]?

    public init() {}

    public func contains(_ workspace: String) -> Bool { unread.contains(workspace) }

    /// Whether this chat's agent finished and nobody has opened the chat since.
    public func contains(_ workspace: String, chat: String) -> Bool { chats?[workspace]?.contains(chat) == true }

    /// What a workspace's chats are at now: every chat that is not idle. A turn that a Stop ends is not a finish, and
    /// one parked on the user, or with a message waiting behind it, hasn't finished.
    /// `chat`: the one on screen, whose finish is seen as it happens.
    public mutating func observe(workspace: String, chats: [String: AccountStreamLiveState], onScreen: Bool, chat: String? = nil) {
        let before = atWork[workspace] ?? []
        let running = Set(chats.filter { $0.value == .working || $0.value == .waiting }.keys)
        let now = running.union(before.filter { chats[$0] == .queued })
        atWork[workspace] = now.isEmpty ? nil : now
        let finished = before.subtracting(now).filter { chats[$0] != .stopping }
        let unseen = finished.subtracting([chat].compactMap(\.self))
        if !unseen.isEmpty { self.chats = (self.chats ?? [:]).merging([workspace: unseen]) { $0.union($1) } }
        // A chat at work again has a newer finish to come.
        if !now.isEmpty, let old = self.chats?[workspace] { keep(old.subtracting(now), in: workspace) }
        if onScreen { return read(workspace) }
        if !finished.isEmpty { mark(workspace) }
    }

    public mutating func read(_ workspace: String) { unread.removeAll { $0 == workspace } }

    public mutating func read(_ workspace: String, chat: String) {
        if let old = chats?[workspace] { keep(old.subtracting([chat]), in: workspace) }
    }

    private mutating func keep(_ left: Set<String>, in workspace: String) {
        chats?[workspace] = left.isEmpty ? nil : left
        if chats?.isEmpty == true { chats = nil }
    }

    public mutating func forget(_ workspace: String) {
        atWork[workspace] = nil
        keep([], in: workspace)
        read(workspace)
    }

    /// Adds what an earlier launch kept. What this launch has heard already is newer, so it ends the work kept before.
    public mutating func restore(_ saved: WorkspaceUnread, heard: [String: [String: AccountStreamLiveState]],
                                 onScreen: String?) {
        var next = saved
        for workspace in unread { next.mark(workspace) }
        if let chats { next.chats = (next.chats ?? [:]).merging(chats) { $0.union($1) } }
        for (workspace, chats) in heard { next.observe(workspace: workspace, chats: chats, onScreen: workspace == onScreen) }
        if let onScreen { next.read(onScreen) }
        self = next
    }

    private mutating func mark(_ workspace: String) {
        read(workspace)
        unread.append(workspace)
        if unread.count > Self.limit {
            for old in unread.prefix(unread.count - Self.limit) { keep([], in: old) }
            unread.removeFirst(unread.count - Self.limit)
        }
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
