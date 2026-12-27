import SwiftUI
import ZerosCore

extension SessionDesk {
    /// The desk of one open session: what its cards ask of the screen goes through the session's model.
    convenience init(_ model: SessionModel) {
        self.init(store: model.store, workspaces: model.workspaces, requests: model.scope.recovery)
        chat = model.chat
        hooks.say = { [weak model] in model?.say(SessionNotice(id: $0, words: $0)) }
        hooks.restore = { [weak model] in model?.restore($0, $1) }
        hooks.clear = { [weak model] in model?.composer.clear() }
        hooks.edit = { [weak model] in model?.edit(queued: $0.userMessageId, $0) }
        hooks.newChat = { [weak model] in model?.startChat(with: $0, options: $1) }
        hooks.moveToNewChat = { [weak model] id, content, options in
            await model?.sendInNewChat(content, options: options, moving: id)
        }
        hooks.open = { UIApplication.shared.open($0) }
        hooks.fold = { [weak model] in model?.showCards() }
    }
}

private extension SessionModel {
    /// Sends the message in a new chat of this workspace and goes there. When the iPhone can't keep it, you stay here.
    func startChat(with content: SendContent, options: SendOptions) {
        Task { await sendInNewChat(content, options: options) }
    }

    func sendInNewChat(_ content: SendContent, options: SendOptions, moving id: String? = nil) async {
        guard let chat = workspaces.startSession(in: workspace, from: key.chatID, fresh: id != nil),
              let next = scope.chats.store(for: chat) else {
            return say(SessionNotice(id: "new-chat", words: String(localized: "That didn’t work. Try again")))
        }
        // Keep the same workspace-wide message ID across both saves. The old queue stays blocked until the new one owns it.
        do { try await next.sender.send(content, options: options, id: id) } catch {
            return say(SessionNotice(id: "new-chat", words: String(localized: "iPhone is full, not saved")))
        }
        if let id { _ = await store.sender.remove(id) }
        open(chat: chat)
    }
}
