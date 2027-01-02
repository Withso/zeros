import SwiftUI
import ZerosCore

/// The session's title: the workspace, and under it the repository and the chat. A tap opens Apple's menu with the
/// workspace's chats.
struct SessionTitleMenu: View {
    let model: SessionModel

    /// The workspace's name, for VoiceOver and the back button's menu.
    static func title(_ model: SessionModel) -> String { model.row.map { $0.title ?? $0.name } ?? "" }

    /// More than this many would fill the screen. The rest stand in All chats.
    static let most = 8

    /// The chats of the menu. The one on screen is always among them.
    static func listed(_ model: SessionModel) -> [WorkspaceChat] {
        let all = model.openChats
        let first = Array(all.prefix(most))
        guard !first.contains(where: { $0.id == model.key.chatID }), let own = all.first(where: { $0.id == model.key.chatID })
        else { return first }
        return first.dropLast() + [own]
    }

    var body: some View {
        Menu {
            SessionTitleChats(model: model)
            Section {
                if model.canStartChat {
                    Button { model.composeChat() } label: { Label { Text("New chat") } icon: { Image("lucide-plus") } }
                }
                Button { model.showChats() } label: { Label { Text("All chats") } icon: { Image("lucide-list-todo") } }
            }
        } label: {
            let words = Self.words(model)
            SessionTitleLabel(title: words.title, repository: words.place, detail: words.detail,
                              status: model.status(of: model.key.chatID), liveVisible: model.liveVisible)
        }
        .menuOrder(.fixed)
        .accessibilityIdentifier("session-title")
    }

    /// A chat without a message is new: its own name leads, and the workspace stands below. It leads too where this
    /// version of the app can't read the workspace. A first message that only waits for the workspace or the connection
    /// counts: the two lines don't change places when it goes out.
    static func words(_ model: SessionModel) -> (title: String, place: String, detail: String) {
        let repository = model.row?.repository.repositoryName ?? "", chat = model.listedChat.name
        if model.store.startNotice != nil, model.row?.title == nil {
            return (String(localized: "New workspace"), repository, "")
        }
        let isNew = SessionTimelineState.current(model) == .empty && model.desk.messages.isEmpty
            && !Self.holdsMessage(model.store.sender.queue)
        if title(model).isEmpty || isNew { return (chat, title(model), repository) }
        return (title(model), repository, model.isAsleep && !model.isArchived ? String(localized: "Asleep") : chat)
    }

    /// A message you sent, also while its photos go up, and after a Stop until it is known whether the agent had it.
    static func holdsMessage(_ queue: ChatSendQueue) -> Bool {
        !queue.entries.isEmpty || queue.uploadingMessage != nil || !queue.unsettled.isEmpty
    }
}

private struct SessionTitleChats: View {
    let model: SessionModel

    var body: some View {
        Section {
            ForEach(SessionTitleMenu.listed(model)) { chat in
                let draft = model.workspaces.hasDraft(model.chatKey(chat))
                let words = SessionChatWords.state(model.status(of: chat.id), of: chat)
                // A tick is a toggle's in Apple's menus; choosing the chat you are in changes nothing.
                Toggle(isOn: Binding { chat.id == model.key.chatID } set: { _ in model.show(chat) }) {
                    // The menu can read the title and subtitle directly, skipping the toggle’s label.
                    let name = Text(verbatim: chat.name)
                    draft ? name.accessibilityLabel(SessionChatWords.draftLabel(chat, state: "")) : name
                    if !words.isEmpty { Text(verbatim: words) }
                    if draft { Image("lucide-pencil") }
                }
                .accessibilityLabel(SessionChatWords.draftLabel(chat, state: words), isEnabled: draft)
                .accessibilityIdentifier(draft ? "chat-draft-\(chat.id)" : "chat-\(chat.id)")
            }
        }
    }
}

/// Two lines in the bar. Bar items don't grow with the text size, so a long press shows them large.
struct SessionTitleLabel: View {
    let title: String
    /// What leads the second line: the repository, or for a new chat its workspace.
    let repository: String
    let detail: String
    let status: WorkspaceChatStatus
    var liveVisible = false

    static func mark(_ status: WorkspaceChatStatus, liveVisible: Bool) -> WorkspaceChatStatus {
        status == .working && liveVisible ? .idle : status
    }

    @Environment(\.dynamicTypeSize) private var typeSize

    /// At iOS' largest text sizes the name stands alone. Asked of the app: a bar keeps those sizes from its own parts.
    private var isAlone: Bool {
        typeSize.isAccessibilitySize || UIApplication.shared.preferredContentSizeCategory.isAccessibilityCategory
    }

    var body: some View {
        VStack(spacing: 1) {
            HStack(spacing: 6) {
                SessionTitleMark(status: Self.mark(status, liveVisible: liveVisible), seed: title)
                Text(verbatim: title).font(.headline).foregroundStyle(ZerosColor.ink)
                Image("lucide-chevron-down").font(.caption2).foregroundStyle(ZerosColor.secondary)
            }
            if !isAlone {
                HStack(spacing: 5) {
                    if !repository.isEmpty { Text(verbatim: repository) }
                    // Drawn, not written: the contrast audit judges a written dot.
                    if !repository.isEmpty, !detail.isEmpty { Circle().frame(width: 2.5, height: 2.5) }
                    if !detail.isEmpty { Text(verbatim: detail) }
                }
                .font(.footnote).foregroundStyle(ZerosColor.secondary)
            }
        }
        .lineLimit(1).truncationMode(.tail)
        // A principal item isn't narrowed by the bar, so a long name would run under back and ⋯.
        .frame(maxWidth: 230, minHeight: 44).contentShape(.rect)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: title))
        .accessibilityValue(Text(verbatim: spoken))
        .accessibilityHint("Shows the chats of this workspace")
        .accessibilityShowsLargeContentViewer { Text(verbatim: title) }
    }

    private var spoken: String {
        [repository, detail, SessionChatWords.word(status)].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

/// Only what counts while you are here: the moving mark while the agent works, the orange dot when it needs you.
private struct SessionTitleMark: View {
    let status: WorkspaceChatStatus
    let seed: String
    @Environment(\.accessibilityDifferentiateWithoutColor) private var withoutColour

    var body: some View {
        switch status {
        case .working: PuzzleGlyph(seed: seed, working: true, size: 16)
        case .needsYou where withoutColour:
            Image("lucide-circle-question-mark").boardFont(15, relativeTo: .headline).foregroundStyle(Color("orange-text"))
        case .needsYou: Circle().fill(Color("orange-text")).frame(width: 8, height: 8)
        case .done, .idle: EmptyView()
        }
    }
}

/// How a chat is doing, in one word, or else when something last happened in it.
enum SessionChatWords {
    static func word(_ status: WorkspaceChatStatus) -> String? {
        switch status {
        case .needsYou: String(localized: "Needs you")
        case .working: String(localized: "Working")
        case .done: String(localized: "Done")
        case .idle: nil
        }
    }

    static func state(_ status: WorkspaceChatStatus, of chat: WorkspaceChat, now: Date = Date()) -> String {
        word(status) ?? chat.date.map { SessionDay.words($0, now: now) } ?? ""
    }

    static func draftLabel(_ chat: WorkspaceChat, state: String) -> Text {
        Text(verbatim: [chat.name, String(localized: "Draft"), state].filter { !$0.isEmpty }.joined(separator: ", "))
    }

    static func tone(_ status: WorkspaceChatStatus) -> Color {
        switch status {
        case .needsYou: Color("orange-text")
        case .done: Color("violet-text")
        case .working, .idle: ZerosColor.secondary
        }
    }
}
