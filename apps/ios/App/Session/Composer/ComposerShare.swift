import Foundation
import Observation
import ZerosCore

/// What you add to a chat from another app: which chat, a few words, and what you brought along.
@MainActor @Observable
final class ComposerShare {
    let id = UUID().uuidString.lowercased()
    private let chatID = UUID().uuidString.lowercased()
    private let promptID = UUID().uuidString.lowercased()
    private(set) var options: SharedSessionOptions?
    var newSession = false
    var enterSession: (() -> Void)?
    var projectID: String?
    var choice: AgentChoice?
    var starts: [NewSessionStart.Scope: NewSessionStart] = [:]
    var reading = 0
    var sending = false
    var failed = false
    var unavailable = false
    var project: SharedSessionOptions.Project? { options?.projects.first { $0.id == projectID } }
    var models: ComposerAgentMenu? {
        guard let options else { return nil }
        return ComposerAgentMenu(options.models, wanted: choice, savedAgent: nil)
    }

    func pick(_ pick: ComposerAgentMenu.Choice) {
        guard let models, let options else { return }
        choice = options.models.choice(preferring: models.pick(pick))
    }

    func start(_ source: SharedSessionOptions.Source) -> NewSessionStart {
        if let start = starts[source.id] { return start }
        let pick = source.start
        guard pick.branch == nil, pick.missingBranch == nil, let branch = source.defaultBranch else { return pick }
        return pick.choosing(branch)
    }

    func session(at date: Date) -> SharedSession? {
        guard newSession, ready, let options, let project, let choice else { return nil }
        return SharedSession(id: id, chatID: chatID, promptID: promptID, options: options,
                             project: project, starts: project.sources.map { start($0) }, choice: choice,
                             text: text, items: accepted, sharedAt: date)
    }

    private(set) var chats: [SharedChat] = []
    var chosen: SharedChat.ID?
    var text = ""
    private(set) var items: [ComposerItem] = []

    /// `asked` is the chat you tapped in the share sheet's top row; without one it is the chat you used last. One you
    /// can't share into any more chooses nothing, so nothing lands in another chat than the one you meant.
    init(chats: [SharedChat], asked: SharedChat.ID? = nil, options: SharedSessionOptions? = nil) {
        self.options = options
        projectID = options?.selected
        choice = options?.preferred
        offer(chats, choosing: asked ?? chats.first?.id)
    }

    /// The chats changed while the sheet was open.
    func offer(_ chats: [SharedChat]) {
        let key = self.chats.first { $0.id == chosen }?.key
        offer(chats, choosing: chats.first { $0.key == key }?.id)
    }

    private func offer(_ chats: [SharedChat], choosing id: SharedChat.ID?) {
        self.chats = chats
        chosen = chats.first { $0.id == id }?.id
    }

    func recover(from inbox: SharedInbox, after error: SharedInboxError) async {
        let original = chats.first { $0.id == chosen }?.key.workspace.account
        let owner = newSession ? options?.account : original
        let recent = await inbox.chats()
        let index = await inbox.options()
        offer(recent.filter { $0.key.workspace.account == owner })
        chosen = nil
        if index?.account == owner, index?.organizationID == options?.organizationID {
            let before = project
            for source in before?.sources ?? [] { starts[source.id] = start(source) }
            options = index
            if before?.sources.map(\.id) != project?.sources.map(\.id) {
                projectID = nil
                starts = [:]
            }
        } else {
            options = nil
        }
        if error == .chatGone || options == nil { newSession = false }
        unavailable = chats.isEmpty && options == nil
        failed = true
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
        guard !words.isEmpty, SharedInbox.safeWords(words) else { return }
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
    private var accepted: [ComposerItem] { items.filter { !$0.staysBehind } }

    private var ready: Bool {
        !sending && !unavailable && reading == 0 && !items.contains { $0.state == .preparing }
            && accepted.count <= AttachmentPolicy.maxCount && (!ComposerText(text).isBlank || !accepted.isEmpty)
    }

    var canSend: Bool {
        guard ready, SharedInbox.safeWords(text) else { return false }
        guard newSession else { return chosen != nil }
        guard let options, let project, let choice else { return false }
        return options.permits(project, starts: project.sources.map { start($0) }, choice: choice)
    }

    func message(at date: Date) -> SharedMessage? {
        guard !newSession, canSend, let chat = chats.first(where: { $0.id == chosen }) else { return nil }
        return SharedMessage(id: id, chat: chat.key, text: text, items: accepted,
                             sharedAt: date)
    }
}
