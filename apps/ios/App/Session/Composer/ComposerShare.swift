import Foundation
import Observation
import ZerosCore

/// What you add to a chat from another app: which chat, a few words, and what you brought along.
@MainActor @Observable
final class ComposerShare {
    let id = UUID().uuidString
    private(set) var chats: [SharedChat] = []
    var chosen: SharedChat.ID?
    var text = ""
    private(set) var items: [ComposerItem] = []

    /// `asked` is the chat you tapped in the share sheet's top row; without one it is the chat you used last. One you
    /// can't share into any more chooses nothing, so nothing lands in another chat than the one you meant.
    init(chats: [SharedChat], asked: SharedChat.ID? = nil) {
        offer(chats, choosing: asked ?? chats.first?.id)
    }

    /// The chats changed while the sheet was open.
    func offer(_ chats: [SharedChat]) { offer(chats, choosing: chosen) }

    private func offer(_ chats: [SharedChat], choosing id: SharedChat.ID?) {
        self.chats = chats
        chosen = chats.first { $0.id == id }?.id
    }

    func found(_ search: String) -> [SharedChat] {
        let search = search.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !search.isEmpty else { return chats }
        return chats.filter { chat in
            [chat.title, chat.workspace].contains { $0.localizedStandardContains(search) }
        }
    }

    /// A link or a few words from the other app. They stand in the field, where you can change them.
    func add(words: String) {
        let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return }
        text += text.isEmpty ? words : "\n" + words
    }

    func add(_ item: ComposerItem) { items.append(item) }

    /// False when you took it away meanwhile.
    @discardableResult
    func update(_ item: ComposerItem) -> Bool {
        guard let index = items.firstIndex(where: { $0.id == item.id }) else { return false }
        items[index] = item
        return true
    }

    func remove(_ id: ComposerItem.ID) { items.removeAll { $0.id == id } }

    /// What can't go never holds the rest back. What is still being read does.
    var canSend: Bool {
        chosen != nil && !items.contains { $0.state == .preparing }
            && (!ComposerText(text).isBlank || items.contains { !$0.staysBehind })
    }

    func message(at date: Date) -> SharedMessage? {
        guard canSend, let chat = chats.first(where: { $0.id == chosen }) else { return nil }
        return SharedMessage(id: id, chat: chat.key, text: text, items: items.filter { !$0.staysBehind },
                             sharedAt: date)
    }
}
