import Foundation
import ZerosCore

/// What you shared into chats from other apps. The extension only leaves it on this iPhone, because only the app is
/// signed in, so it goes out when Zeros opens. In return the extension offers the chats you used last.
@MainActor
final class SharedMessages {
    private let owner: OrganizationKey
    private let inbox: SharedInbox
    private let files: AttachmentFiles
    private let workspaces: WorkspaceStore
    private let chats: ChatRegistry
    private let suggests: Bool
    /// On their way: each until it stands in its chat's queue, or in its chat's field.
    private var going: Set<String> = []
    private var models: [String: ComposerModel] = [:]
    private var valid = true

    /// `suggests`: whether iOS hears of the chats you write in, for the top row of its share sheet.
    init(owner: OrganizationKey, inbox: SharedInbox, files: AttachmentFiles, workspaces: WorkspaceStore,
         chats: ChatRegistry, suggests: Bool = true) {
        self.owner = owner
        self.inbox = inbox
        self.files = files
        self.workspaces = workspaces
        self.chats = chats
        self.suggests = suggests
    }

    // MARK: Sending

    /// Sends what waits. Without a connection it goes on waiting, and is asked for again once there is one.
    func send() async {
        guard valid, chats.online, let waiting = try? await inbox.messages(of: owner.account) else { return }
        for message in waiting where owner.workspace(message.chat.workspace.workspaceID) == message.chat.workspace {
            guard valid, going.insert(message.id).inserted else { continue }
            if await !start(message) { going.remove(message.id) }
        }
    }

    /// False when it can't go now.
    private func start(_ message: SharedMessage) async -> Bool {
        let key = message.chat, workspace = message.chat.workspace
        await workspaces.openWorkspace(workspace)
        async let sessions: Void = workspaces.loadSessions(in: workspace)
        async let options: Void = workspaces.loadAgentOptions(workspace)
        _ = await (sessions, options)
        // A chat that was deleted takes no more messages. What you wrote waits in a new one.
        if workspaces.sessions(in: workspace)?.value?.chatDeletions.contains(key.chatID) == true {
            guard let new = workspaces.startSession(in: workspace), let model = await model(of: message, in: new) else { return false }
            await leave(message, model, in: new)
            return true
        }
        guard workspaces.session(key) != nil, let store = chats.store(for: key),
              let options = store.sendOptions(workspaces.agentOptions(workspace)?.value),
              let model = await model(of: message, in: key), valid else { return false }
        models[message.id] = model
        model.isAsleep = { [weak workspaces] in workspaces?.document(workspace)?.state == .known(.stopped) }
        model.stayed = { [weak self, weak model] in
            guard let self, let model, going.contains(message.id) else { return }
            Task { await self.leave(message, model, in: key) }
        }
        model.send { [weak self] content in
            try await Self.put(content, options, in: store.sender, as: message)
            await self?.finish(message)
        }
        return true
    }

    /// A chat takes one message at a time: one that comes while another is being saved goes right after it.
    private static func put(_ content: SendContent, _ options: SendOptions, in sender: ChatSender, as message: SharedMessage) async throws {
        while true {
            do { return try await sender.send(content, options: options, id: message.id.lowercased()) } catch SendError.inProgress {
                try await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    private func finish(_ message: SharedMessage) async {
        going.remove(message.id)
        models[message.id] = nil
        try? await inbox.remove(message)
    }

    /// The message in a field of its own, beside the chat's: what you are writing there stays as it is.
    private func model(of message: SharedMessage, in chat: ChatCacheKey) async -> ComposerModel? {
        let copy = SharedMessage(id: message.id, chat: chat, text: message.text, items: message.items, sharedAt: message.sharedAt)
        guard let store = chats.store(for: chat), let draft = try? await inbox.draft(of: copy, in: files) else { return nil }
        return store.composer.beside(draft)
    }

    /// It couldn't go by itself: its words and files wait in the chat's field, where you see what is wrong.
    private func leave(_ message: SharedMessage, _ model: ComposerModel, in chat: ChatCacheKey) async {
        guard valid, let field = chats.store(for: chat)?.composer else { return }
        let note = model.note
        await field.takeOver(model)
        if let note { field.note = note }
        await field.settled()
        await finish(message)
    }

    // MARK: The chats to share into

    /// You opened this chat, or its name changed while it was open.
    func use(_ chat: SharedChat) async {
        guard valid, chat.key.workspace.account == owner.account else { return }
        try? await inbox.use(chat)
    }

    /// You sent a message there.
    func sent(to chat: SharedChat) {
        guard valid, suggests else { return }
        ShareSuggestions.sent(to: chat)
        Task { await use(chat) }
    }

    // MARK: Access

    func forget(_ workspace: ChatCacheKey.Workspace) {
        for (id, model) in models where model.key.workspace == workspace {
            model.invalidate()
            models[id] = nil
            going.remove(id)
        }
        if suggests { ShareSuggestions.forget(workspace) }
    }

    func invalidate() {
        valid = false
        for model in models.values { model.invalidate() }
        models = [:]
        going = []
    }
}
