import Foundation
import ZerosCore

extension WorkspaceChat {
    /// A chat's name in lists and titles. One nobody named yet says so.
    var name: String { title ?? String(localized: "Untitled chat") }
}

/// The chats of the workspace this session is one of.
extension SessionModel {
    func chatKey(_ chat: WorkspaceChat) -> ChatCacheKey { ChatCacheKey(workspace: workspace, chatID: chat.id) }

    /// The chat on screen. One that was only started here has no name and no date yet.
    var listedChat: WorkspaceChat {
        workspaces.session(key)?.chat ?? pendingChat(key)
    }

    private func pendingChat(_ key: ChatCacheKey) -> WorkspaceChat {
        let queue = scope.chats.existing(key)?.sender.queue
        let title = (queue?.delivered?.text ?? queue?.entries.first?.text).flatMap(ChatNaming.title)
        return WorkspaceChat(id: key.chatID, title: title ?? String(localized: "New chat"))
    }

    /// The server lists it, so it can be renamed, closed and copied.
    var isListed: Bool { workspaces.session(key) != nil }
    var isClosed: Bool { workspaces.isClosed(key) }

    var canStartChat: Bool {
        scope.authorizes(.workspace(workspace)) && scope.organization()?.id == workspace.organizationID && scope.mayWrite(in: workspace)
    }
    /// Names and closings are changed by people who may write here, where the server takes such changes.
    var canEditChats: Bool { canStartChat && (row?.chatEdits ?? 0) >= 1 }

    /// The open chats, the one something happened in last first. The one on screen is always among them, also before
    /// the server knows of it, unless it is closed.
    var openChats: [WorkspaceChat] {
        let listed = workspaces.chats(in: workspace)
        let waiting = workspaces.waitingChats(in: workspace).filter { $0 != key.chatID }
            .map { pendingChat(ChatCacheKey(workspace: workspace, chatID: $0)) }
        return (isListed ? [] : [listedChat]) + waiting + listed
    }

    var closedChats: [WorkspaceChat] { workspaces.chats(in: workspace, closed: true) }

    /// How a chat is doing. The one on screen knows by itself that a message is on its way, and is never "Done".
    func status(of chat: String) -> WorkspaceChatStatus {
        if chat == key.chatID, desk.hasAsk { return .needsYou }
        return activity(of: chat)
    }

    private func activity(of chat: String) -> WorkspaceChatStatus {
        let status = workspaces.status(of: chat, in: workspace)
        guard chat == key.chatID else { return status }
        if status == .needsYou || store.sender.shownLive == .waiting { return .needsYou }
        return status == .working || isWorking ? .working : .idle
    }

    // MARK: Going to one

    /// Goes to a chat of this workspace. The one on screen stays.
    func show(_ chat: WorkspaceChat) {
        guard chat.id != key.chatID else { return }
        open(chat: chatKey(chat))
    }

    /// An empty new chat is on screen already.
    var isBlank: Bool {
        !isListed && !store.created && composer.isEmpty && store.sender.queue.entries.isEmpty
    }

    func newChat() {
        guard !isBlank else { return }
        newChat(with: nil)
    }

    // MARK: Changing one

    /// Whether a chat can be closed: one the server lists, or a new one that there is another chat to leave it for.
    func canClose(_ chat: WorkspaceChat) -> Bool {
        guard canEditChats, !chat.isClosed else { return false }
        return workspaces.session(chatKey(chat)) != nil || openChats.contains { $0.id != chat.id }
    }

    func askForName(of chat: WorkspaceChat) { work.question = .rename(chat) }

    @discardableResult
    func rename(_ chat: WorkspaceChat, to typed: String) -> Task<Void, Never>? {
        let key = chatKey(chat)
        guard let name = CloudChatEdit.name(typed), name != workspaces.session(key)?.chat.title else { return nil }
        return Task {
            do { try await workspaces.edit(key, .rename(name)) }
            catch { work.problem = Self.problem(error, String(localized: "The chat couldn’t be renamed. Try again.")) }
        }
    }

    /// Closes a chat at once, or asks first when that would stop its agent or hold back words that still wait.
    @discardableResult
    func close(_ chat: WorkspaceChat) -> Task<Void, Never> {
        Task {
            if await holdsWork(chat) { work.question = .close(chat) } else { await closeNow(chat) }
        }
    }

    /// The agent works in the chat, or messages wait there on this phone.
    private func holdsWork(_ chat: WorkspaceChat) async -> Bool {
        if hasAgentAtWork(chat) { return true }
        guard let sender = scope.chats.store(for: chatKey(chat))?.sender else { return false }
        await sender.load()
        return sender.atWork || !sender.queue.entries.isEmpty
    }

    func hasAgentAtWork(_ chat: WorkspaceChat) -> Bool { [.working, .needsYou].contains(activity(of: chat.id)) }

    /// After a yes, or where nothing had to be asked: stops the agent, closes the chat, and goes to the next one when it
    /// was the one on screen.
    func closeNow(_ chat: WorkspaceChat) async {
        let key = chatKey(chat), work = work
        do { try await scope.chats.store(for: key)?.sender.keepFilesOnClose() }
        catch {
            work.problem = String(localized: "Couldn’t save this message. Try again.")
            return
        }
        // Never sent, so nobody but this phone knows it: leaving it is all there is to do.
        guard let known = workspaces.session(key)?.chat else { return leave(chat) }
        let stops = await holdsWork(chat)
        if stops, let sender = scope.chats.store(for: key)?.sender, let reason = await sender.stopTurn(),
           reason != .alreadyFinished {
            if key != self.key { say(SessionNotice(id: "stop", words: SessionStopNotice(reason).text)) }
            return
        }
        leave(chat)
        do {
            // The server learns a moment later that the agent stopped.
            try await workspaces.edit(key, .closed(true), patience: stops ? .seconds(15) : .zero)
            work.say(closed: known)
        } catch {
            work.problem = (error as? CloudRefusal)?.code == "session_busy"
                ? String(localized: "The agent still works in the chat, so it stays open. Stop the agent and try again.")
                : Self.problem(error, String(localized: "The chat couldn’t be closed. Try again."))
        }
    }

    /// From the chat on screen to the one something happened in last, or to a new one when it was the only one.
    private func leave(_ chat: WorkspaceChat) {
        guard chat.id == key.chatID else { return }
        sheet = nil
        if let next = openChats.first(where: { $0.id != chat.id }) { show(next) } else if isListed { newChat() }
    }

    /// Opens a closed chat again and goes to it.
    @discardableResult
    func reopen(_ chat: WorkspaceChat) -> Task<Void, Never> {
        let key = chatKey(chat), work = work
        if work.closed?.id == chat.id { work.closed = nil }
        show(chat)
        return Task {
            do { try await workspaces.edit(key, .closed(false)) }
            catch { work.problem = Self.problem(error, String(localized: "The chat couldn’t be opened again. Try again.")) }
        }
    }

    // MARK: The workspace

    /// Any chat of the workspace has an agent at work, which archiving ends.
    var hasAgentAtWork: Bool { openChats.contains(where: hasAgentAtWork) }

    /// Archives it, after a yes. Its screen goes once it is.
    func archive() async {
        let work = work
        work.archived = false
        do {
            try await workspaces.archive(workspace)
            work.archived = true
        } catch {
            work.problem = Self.problem(error, String(localized: "The workspace couldn’t be archived. Try again."))
        }
    }

    /// Without a network that is the reason, whatever was tried.
    static func problem(_ error: any Error, _ words: String) -> String {
        guard let error = error as? URLError, [.notConnectedToInternet, .networkConnectionLost, .dataNotAllowed].contains(error.code) else {
            return words
        }
        return String(localized: "You’re offline. Try again when you’re connected.")
    }
}
