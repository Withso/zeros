import Foundation
import ZerosCore

/// What stands in the place of the chat: its messages, or why there are none.
nonisolated enum SessionTimelineState: Equatable {
    /// It is read for the first time.
    case loading
    case failed, offline
    /// It was deleted.
    case gone
    /// A chat without a message.
    case empty
    case chat

    struct Facts: Equatable {
        /// The chat stands in the workspace's list.
        var isListed = true
        /// The list was read, or a saved copy of it. Before that nobody knows whether a chat is new or only not listed yet.
        var hasList = true
        /// The list names it as deleted, or no longer has it.
        var isDeleted = false
        /// The first message was accepted here. Its summary can arrive before the first page.
        var isCreated = false
        /// The page is worked out, and how many things stand on it.
        var items: Int?
        /// The saved copy or the server gave the chat's rows, which the page is made from.
        var isRead = false
        /// Your messages that are on their way.
        var outgoing = 0
        /// The last read brought nothing.
        var missed = false
        var online = true
    }

    init(_ facts: Facts) {
        if facts.isDeleted {
            self = .gone
        } else if (facts.items ?? 0) > 0 || (facts.outgoing > 0 && (facts.items != nil || !facts.isListed || facts.isCreated)) {
            self = .chat
        } else if facts.items != nil || (!facts.isListed && !facts.isCreated && facts.hasList) {
            self = .empty
        } else if facts.isRead {
            self = .loading
        } else if !facts.online {
            self = .offline
        } else {
            self = facts.missed ? .failed : .loading
        }
    }

    /// A line and a button in the middle, and no message field.
    var isQuiet: Bool { self == .failed || self == .offline || self == .gone }
}

extension SessionTimelineState {
    @MainActor static func current(_ model: SessionModel) -> SessionTimelineState {
        let store = model.store, sessions = model.workspaces.sessions(in: model.workspace)
        var facts = Facts()
        facts.isListed = store.metadata != nil
        facts.hasList = sessions?.value != nil
        facts.isDeleted = !facts.isListed && sessions?.value?.chatDeletions.contains(model.key.chatID) == true
        // Keep the first bubble through listing: the server lists a chat before it has any of its rows. In an older chat a
        // new send alone cannot stand for its history.
        let outgoing = SessionOutgoing.messages(model), messages = store.metadata?.historyCache?.messageCount
        facts.isCreated = (store.created && (!facts.isListed || messages == 1))
            || outgoing.contains { $0.id == store.sender.opening }
        facts.items = model.chat.page?.items.count
        facts.isRead = store.transcript.value != nil
        // The first message, while it is changed, leaves a moment before the new one comes.
        facts.outgoing = outgoing.count + (model.changesSent ? 1 : 0)
        // A chat made here is read only once the workspace lists it.
        facts.missed = facts.isListed ? store.transcript.missed : sessions?.missed == true
        facts.online = store.sender.pathOnline
        return SessionTimelineState(facts)
    }
}
