import SwiftUI
import ZerosCore

extension SessionModel {
    func showChats() { present("chats") { [self] in SessionChatsSheet(model: self) } }
}

struct SessionChatsSheet: View {
    let model: SessionModel
    @State private var showsClosed = false
    @State private var earlier: ChatCacheKey?

    var body: some View {
        // The closed ones have a search field, which needs the room.
        SessionSheet(title: String(localized: "Chats"), detents: showsClosed ? [.large] : [.medium, .large]) {
            List {
                SessionOpenChats(model: model, earlier: earlier)
                SessionClosedChatsRow(count: model.closedChats.count) { showsClosed = true }
            }
            .listStyle(.plain)
            .environment(\.defaultMinListRowHeight, 46)
            .scrollContentBackground(.hidden)
            .contentMargins(.top, 8, for: .scrollContent)
            .navigationSubtitle(Text(verbatim: SessionTitleMenu.title(model)))
            .toolbar {
                if model.canStartChat {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { model.composeChat() } label: { Label { Text("New chat") } icon: { Image("lucide-plus") } }
                    }
                }
            }
            .navigationDestination(isPresented: $showsClosed) { SessionClosedChats(model: model) }
        }
        .sessionQuestions(model, inSheet: true)
        .tint(ZerosColor.ink)
        .accessibilityIdentifier("chats-sheet")
        .task(id: model.canStartChat) {
            guard model.canStartChat else { return }
            await model.newDraft.load()
            earlier = await model.earlierDraft()
        }
    }

    static func movingChat(in chats: [WorkspaceChat], visible: Set<String>, status: (String) -> WorkspaceChatStatus) -> String? {
        chats.first { visible.contains($0.id) && status($0.id) == .working }?.id
    }
}

private struct SessionOpenChats: View {
    let model: SessionModel
    let earlier: ChatCacheKey?
    @State private var visible = Set<String>()

    var body: some View {
        let chats = model.openChats
        let moving = SessionChatsSheet.movingChat(in: chats, visible: visible, status: model.status(of:))
        if model.canStartChat {
            if model.newDraft.hasDraft { NewChatDraftRow(model: model).sessionSheetRow() }
            if let earlier { EarlierChatDraftRow(model: model, earlier: earlier).sessionSheetRow() }
        }
        ForEach(chats) { chat in
            SessionOpenChat(model: model, chat: chat, moving: moving == chat.id, visible: $visible)
                .sessionSheetRow()
                .swipeActions(edge: .trailing) { close(chat) }
        }
    }

    @ViewBuilder private func close(_ chat: WorkspaceChat) -> some View {
        if model.canClose(chat) {
            Button { model.close(chat) } label: { Label { Text("Close") } icon: { Image("lucide-archive") } }
                .tint(Color(uiColor: .darkGray))
        }
    }
}

private struct SessionOpenChat: View {
    let model: SessionModel
    let chat: WorkspaceChat
    let moving: Bool
    @Binding var visible: Set<String>

    var body: some View {
        let draft = model.workspaces.hasDraft(model.chatKey(chat))
        let status = model.status(of: chat.id)
        let state = SessionChatWords.state(status, of: chat)
        let words = status == .done ? state + (chat.date.map { ", " + SessionDay.moment($0) } ?? "") : state
        let label = draft ? SessionChatWords.draftLabel(chat, state: words)
            : Text(verbatim: [chat.name, words].filter { !$0.isEmpty }.joined(separator: ", "))
        Button {
            model.sheet = nil
            model.show(chat)
        } label: { SessionChatRow(chat: chat, status: status, moving: moving, visible: $visible, draft: draft) }
            .buttonStyle(.plain)
            .accessibilityLabel(label)
            .accessibilityIdentifier(draft ? "chat-draft-\(chat.id)" : "chat-\(chat.id)")
            .contextMenu { SessionChatActions(model: model, chat: chat) }
            .accessibilityAddTraits(chat.id == model.key.chatID ? .isSelected : [])
    }
}

/// What holding a chat offers.
private struct SessionChatActions: View {
    let model: SessionModel
    let chat: WorkspaceChat

    var body: some View {
        if model.canEditChats, model.workspaces.session(model.chatKey(chat)) != nil {
            Button { model.askForName(of: chat) } label: { Label { Text("Rename") } icon: { Image("lucide-pencil") } }
        }
        if model.canClose(chat) {
            Button { model.close(chat) } label: { Label { Text("Close") } icon: { Image("lucide-archive") } }
        }
    }
}

private struct SessionChatRow: View {
    let chat: WorkspaceChat
    let status: WorkspaceChatStatus
    let moving: Bool
    @Binding var visible: Set<String>
    let draft: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        SessionChatRowLabel(draft: draft) {
            if status != .idle {
                SessionChatMark(id: chat.id, status: status, moving: moving, visible: $visible)
            }
        } content: {
            SessionTimedRow(date: status == .idle || status == .done ? chat.date : nil) {
                VStack(alignment: .leading, spacing: 0) {
                    Text(verbatim: chat.name).font(.body).foregroundStyle(ZerosColor.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    if status == .needsYou || status == .done, let word = SessionChatWords.word(status) {
                        Text(verbatim: word).boardFont(14).foregroundStyle(SessionChatWords.tone(status))
                    }
                }
            }
        }
        .frame(minHeight: status == .needsYou || status == .done ? 54 : 46)
        .contentShape(.rect)
    }
}

/// Keep a column for the mark even when a chat has no status or is still a private draft.
struct SessionChatRowLabel<Mark: View, Content: View>: View {
    let draft: Bool
    @ViewBuilder let mark: Mark
    @ViewBuilder let content: Content
    @ScaledMetric(relativeTo: .body) private var lead = 20.0

    var body: some View {
        HStack(spacing: 12) {
            ZStack { mark }.frame(width: lead)
            content
            if draft {
                Image("lucide-pencil").font(.body).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
            }
        }
        .padding(.vertical, 6)
    }
}

private struct SessionChatMark: View {
    let id: String
    let status: WorkspaceChatStatus
    let moving: Bool
    @Binding var visible: Set<String>
    @Environment(\.accessibilityDifferentiateWithoutColor) private var withoutColour
    @ScaledMetric(relativeTo: .body) private var mark = 20.0
    @ScaledMetric(relativeTo: .body) private var dot = 8.0

    private var state: RowState {
        switch status {
        case .needsYou: .needsYou
        case .working: .working
        case .done: .finished
        case .idle: .idle
        }
    }

    var body: some View {
        Group {
            if state == .working {
                PuzzleGlyph(seed: id, working: true, surfaceActive: moving, size: mark)
                    .onScrollVisibilityChange(threshold: 0.01) { shown in
                        if shown { visible.insert(id) } else { visible.remove(id) }
                    }
                    .onDisappear { visible.remove(id) }
            } else if withoutColour {
                Image(state.shape).boardFont(15, relativeTo: .body).foregroundStyle(state.tone)
            } else {
                Circle().fill(state.tone).frame(width: dot, height: dot)
            }
        }
        .accessibilityHidden(true)
    }
}

private struct SessionClosedChatsRow: View {
    let count: Int
    let open: () -> Void

    @ScaledMetric(relativeTo: .body) private var lead = 20.0

    var body: some View {
        if count > 0 {
            Button(action: open) {
                HStack(spacing: 12) {
                    Image("lucide-archive").font(.body).foregroundStyle(ZerosColor.secondary)
                        .frame(width: lead).accessibilityHidden(true)
                    Text("Closed chats").font(.body).foregroundStyle(ZerosColor.ink)
                    Spacer(minLength: 0)
                    Text(count, format: .number).boardFont(14).monospacedDigit().foregroundStyle(ZerosColor.quiet)
                }
                .frame(minHeight: 46).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .sessionSheetRow()
            .accessibilityIdentifier("closed-chats")
        }
    }
}

extension View {
    func sessionSheetRow() -> some View {
        listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 22))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
    }
}

struct SessionTimedRow<Content: View>: View {
    let date: Date?
    @ViewBuilder let content: Content
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(spacing: 12))
        layout {
            content.frame(maxWidth: .infinity, alignment: .leading)
            if let date, date != .distantPast {
                Text(verbatim: RowAge.text(date)).boardFont(14).foregroundStyle(ZerosColor.quiet)
                    .fixedSize().accessibilityLabel(Text(verbatim: SessionDay.moment(date)))
            }
        }
    }
}
