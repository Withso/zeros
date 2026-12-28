import SwiftUI
import ZerosCore

extension SessionDesk {
    /// The desk of one open session: what its cards ask of the screen goes through the session's model.
    convenience init(_ model: SessionModel) {
        self.init(store: model.store, workspaces: model.workspaces, requests: model.scope.recovery)
        store.sender.retryScope = model.scope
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
        hooks.sendEdit = { [weak model] choice in
            guard let model, model.changesSent, !model.composer.isLeaving else { return }
            model.pickForEdit(choice)
            model.send()
        }
        hooks.newChat = { [weak model] in model?.startChat(with: $0, options: $1) }
        hooks.retryInNewChat = { [weak model] content, options in
            await model?.sendInNewChat(content, options: options) ?? false
        }
        hooks.moveToNewChat = { [weak model] id, content, options in
            _ = await model?.sendInNewChat(content, options: options, moving: id)
        }
        hooks.open = { UIApplication.shared.open($0) }
        hooks.fold = { [weak model] in model?.showCards() }
    }
}

extension SessionModel {
    /// Sends the message in a new chat of this workspace and goes there. When the iPhone can't keep it, you stay here.
    func startChat(with content: SendContent, options: SendOptions) {
        Task { await sendInNewChat(content, options: options) }
    }

    @discardableResult
    func sendInNewChat(_ content: SendContent, options: SendOptions, moving id: String? = nil,
                       edited: WaitingUpload? = nil, waitedForFiles: Bool = false) async -> Bool {
        if let id, store.sender.queue.entries.first(where: { $0.id == id })?.replaced != nil {
            guard await bringBack() else { return false }
        }
        guard let chat = workspaces.startSession(in: workspace, from: key.chatID, fresh: true),
              let next = scope.chats.store(for: chat) else {
            say(SessionNotice(id: "new-chat", words: String(localized: "That didn’t work. Try again")))
            return false
        }
        // Keep the same workspace-wide message ID across both saves. The old queue stays blocked until the new one owns it.
        do {
            // An edit with no files also supersedes the original. Only a direct retry uses the old record.
            let upload = edited ?? id.flatMap { moving in store.sender.queue.entries.first { $0.id == moving }?.upload }
            // Removing the old row releases its copies. First give the new chat its own.
            for item in upload?.items ?? [] {
                guard let url = composer.url(of: item), let file = item.file else { continue }
                try await next.composer.files.copy(url, as: file, in: chat)
                if let review = await composer.files.review(item.id, in: key) {
                    try await next.composer.files.saveReview(review.comment, item: item, in: chat)
                } else if item.kind == .quote || item.kind == .comment {
                    try await next.composer.files.saveSource(item, in: chat)
                }
            }
            try await next.sender.send(content, options: options, id: id, files: upload, waitedForFiles: waitedForFiles)
        } catch {
            say(SessionNotice(id: "new-chat", words: String(localized: "iPhone is full, not saved")))
            return false
        }
        if let id { _ = await store.sender.remove(id) }
        open(chat: chat)
        return true
    }
}
