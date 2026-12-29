import SwiftUI
import ZerosCore

extension SessionModel {
    func showChats() { present("chats") { [self] in SessionChatsSheet(model: self) } }
}

/// All chats of the workspace, with the same marks as Home, and the closed ones one step deeper.
struct SessionChatsSheet: View {
    let model: SessionModel
    @State private var showsClosed = false

    var body: some View {
        // The closed ones have a search field, which needs the room.
        SessionSheet(title: String(localized: "Chats"), detents: showsClosed ? [.large] : [.medium, .large]) {
            List {
                SessionOpenChats(model: model)
                SessionClosedChatsRow(count: model.closedChats.count) { showsClosed = true }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(14)
            .contentMargins(.top, 8, for: .scrollContent)
            .navigationSubtitle(Text(verbatim: SessionTitleMenu.title(model)))
            .toolbar {
                if model.canStartChat {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { start() } label: { Label { Text("New chat") } icon: { Image("lucide-plus") } }
                            .disabled(model.isBlank)
                    }
                }
            }
            .navigationDestination(isPresented: $showsClosed) { SessionClosedChats(model: model) }
        }
        .sessionQuestions(model, inSheet: true)
        .tint(ZerosColor.ink)
        .accessibilityIdentifier("chats-sheet")
    }

    private func start() {
        model.sheet = nil
        model.newChat()
    }
}

private struct SessionOpenChats: View {
    let model: SessionModel

    var body: some View {
        Section {
            ForEach(model.openChats) { chat in
                SessionOpenChat(model: model, chat: chat)
                    .listRowInsets(EdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 16))
                    // The line starts at the mark, not at the words.
                    .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                    .swipeActions(edge: .trailing) { close(chat) }
            }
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

    var body: some View {
        let draft = model.workspaces.hasDraft(model.chatKey(chat))
        let status = model.status(of: chat.id)
        let words = SessionChatWords.state(status, of: chat)
        Button {
            model.sheet = nil
            model.show(chat)
        } label: { SessionChatRow(chat: chat, status: status, words: words, draft: draft) }
            .buttonStyle(.plain)
            .accessibilityLabel(SessionChatWords.draftLabel(chat, state: words), isEnabled: draft)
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
    let words: String
    let draft: Bool
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var lead = 20.0
    /// As high as the name's line, which the mark stands beside.
    @ScaledMetric(relativeTo: .body) private var line = 22.0

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            SessionChatMark(id: chat.id, status: status).frame(width: lead, height: line)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: chat.name).font(.body).foregroundStyle(ZerosColor.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                if !words.isEmpty {
                    Text(verbatim: words).font(.subheadline).foregroundStyle(SessionChatWords.tone(status))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if draft {
                Image("lucide-pencil").font(.body).foregroundStyle(ZerosColor.secondary)
                    .frame(height: line).accessibilityHidden(true)
            }
        }
        .padding(.vertical, 10).frame(minHeight: 60)
        .contentShape(.rect)
    }
}

/// Home's marks for one chat: the moving mark while its agent works, an orange dot when it needs you, a violet one for a
/// finish you haven't seen, a small quiet dot otherwise. With Differentiate Without Colour each has a shape of its own.
private struct SessionChatMark: View {
    let id: String
    let status: WorkspaceChatStatus
    @Environment(\.accessibilityDifferentiateWithoutColor) private var withoutColour
    @ScaledMetric(relativeTo: .body) private var mark = 18.0
    @ScaledMetric(relativeTo: .body) private var dot = 8.0
    @ScaledMetric(relativeTo: .body) private var small = 5.0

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
                PuzzleGlyph(seed: id, working: true, size: mark)
            } else if withoutColour {
                Image(state.shape).boardFont(15, relativeTo: .body).foregroundStyle(state.tone)
            } else if state.speaks {
                Circle().fill(state.tone).frame(width: dot, height: dot)
            } else {
                Circle().fill(Color("bg5")).frame(width: small, height: small)
            }
        }
        .accessibilityHidden(true)
    }
}

private struct SessionClosedChatsRow: View {
    let count: Int
    let open: () -> Void

    var body: some View {
        if count > 0 {
            Section {
                Button(action: open) {
                    HStack(spacing: 12) {
                        Image("lucide-archive").font(.body).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
                        Text("Closed chats").font(.body).foregroundStyle(ZerosColor.ink)
                        Spacer(minLength: 8)
                        Text(count, format: .number).font(.body).monospacedDigit().foregroundStyle(ZerosColor.secondary)
                        RowChevron()
                    }
                    .frame(minHeight: 48).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                .accessibilityIdentifier("closed-chats")
            }
        }
    }
}
