import Foundation
import ZerosCore

/// How the chat stands, for the line under its title: the first that is true. What passes by itself comes first, then
/// what you may do here, which the missing message field says as well.
enum SessionNotices {
    static let stale = "not-up-to-date"

    static func current(_ model: SessionModel) -> SessionNotice? {
        let chats = model.scope.chats, store = model.store
        if let chat = model.work.closed { return closed(chat) { model.reopen(chat) } }
        if !chats.online { return SessionNotice(id: "offline", words: String(localized: "Offline")) }
        if store.sender.maintenance { return SessionNotice(id: "maintenance", words: String(localized: "Zeros is being updated")) }
        if chats.connection.reconnecting { return SessionNotice(id: "reconnecting", words: String(localized: "Reconnecting…")) }
        // Its reads are refused, so what is here is never the newest.
        if model.isCloudOff { return SessionNotice(id: "cloud-off", words: SessionTrouble.cloudOff) }
        if model.isBehind {
            return SessionNotice(id: stale, words: String(localized: "Not up to date"), action: .init { Task { await store.open() } })
        }
        if model.isUnavailable { return SessionNotice(id: "unavailable", words: String(localized: "Not available in this version")) }
        if model.isArchived { return SessionNotice(id: "archived", words: String(localized: "Archived")) }
        if model.isViewOnly { return SessionNotice(id: "view-only", words: String(localized: "View only")) }
        if model.isClosed {
            let chat = model.listedChat, again = SessionNotice.Action(title: String(localized: "Open again")) { model.reopen(chat) }
            return SessionNotice(id: "closed", words: String(localized: "Closed"), action: model.canEditChats ? again : nil)
        }
        return nil
    }

    /// `“Bottom bar” closed`, with Undo. Only the name is cut where there is no room.
    static func closed(_ chat: WorkspaceChat, undo: @escaping @MainActor () -> Void) -> SessionNotice {
        // The words around the name are one sentence for a translator.
        let mark = "\u{FFFC}", around = String(localized: "“\(mark)” closed").components(separatedBy: mark)
        return SessionNotice(id: "closed-" + chat.id, words: around[0], name: chat.name, after: around.dropFirst().joined(),
                             action: .init(title: String(localized: "Undo"), run: undo))
    }
}

extension SessionModel {
    /// The workspace needs a newer app. Its chats can be read, nothing more.
    var isUnavailable: Bool {
        if case .unavailableInThisVersion = workspaces.detail(workspace)?.value { true } else { false }
    }

    /// The saved chat is on screen, or only the message that began it, and the server didn't answer for what is new. A
    /// page further up that didn't come says so in its own words.
    var isBehind: Bool {
        store.missedLatest && (store.transcript.value != nil || SessionTimelineState.current(self) == .chat)
    }
    var canPullToRetry: Bool { notice?.id == SessionNotices.stale }
}
