import SwiftUI
import ZerosCore

extension SessionDesk {
    /// The desk of one open session: what its cards ask of the screen goes through the session's model.
    convenience init(_ model: SessionModel) {
        self.init(store: model.store, workspaces: model.workspaces, requests: model.scope.recovery)
        chat = model.chat
        hooks.canWrite = { [weak model] in
            guard let model else { return false }
            return model.canWrite && model.workspaces.hasConfirmedSession(model.key)
        }
        hooks.page = { [weak model] in model?.chat.page }
        hooks.ownsPlan = { [weak model] id in
            guard let chat = model?.chat, let turn = chat.page?.planTurns[id] else { return false }
            return chat.mine.contains(turn)
        }
        hooks.say = { [weak model] in model?.say(SessionNotice(id: $0, words: $0)) }
        hooks.restore = { [weak model] in model?.restore($0, $1) }
        hooks.clear = { [weak model] in model?.composer.clear() }
        hooks.edit = { [weak model] in model?.edit(queued: $0.userMessageId, $0) }
        hooks.newChat = { [weak model] in model?.startChat(with: $0, options: $1) }
        hooks.open = { UIApplication.shared.open($0) }
        hooks.fold = { [weak model] in model?.showCards() }
    }
}

private extension SessionModel {
    /// Sends the message in a new chat of this workspace and goes there. When the iPhone can't keep it, you stay here.
    func startChat(with content: SendContent, options: SendOptions) {
        guard let chat = workspaces.startSession(in: workspace, from: key.chatID), let next = scope.chats.store(for: chat) else {
            return say(SessionNotice(id: "new-chat", words: String(localized: "That didn’t work. Try again")))
        }
        Task {
            do { try await next.sender.send(content, options: options) } catch {
                return say(SessionNotice(id: "new-chat", words: String(localized: "iPhone is full, not saved")))
            }
            open(chat: chat)
        }
    }
}
