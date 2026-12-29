import SwiftUI
import ZerosCore

private nonisolated struct SessionChatWidth: EnvironmentKey { static let defaultValue: CGFloat = 0 }

extension EnvironmentValues {
    /// How wide the chat is, for what Apple lifts out of it.
    var sessionChatWidth: CGFloat {
        get { self[SessionChatWidth.self] }
        set { self[SessionChatWidth.self] = newValue }
    }
}

/// What the agent said, and under a finished answer the files it changed and its two buttons.
struct SessionWordsView: View {
    let words: SessionWords
    /// What the answer took.
    let turn: SessionTurn?
    /// The files its turn changed.
    let changes: [TurnChange]
    let model: SessionModel
    let isInChat: Bool
    @Environment(\.sessionChatWidth) private var width

    var body: some View {
        VStack(alignment: .leading, spacing: SessionChatMetrics.gap) {
            SessionMarkdown(blocks: words.blocks, model: model, isWriting: words.isWriting)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
                .contextMenu {
                    SessionWordsMenu(words: words, turn: turn, model: model, isInChat: isInChat)
                } preview: {
                    preview
                }
            if !changes.isEmpty { SessionTurnChanges(changes: changes, model: model) }
            if words.isAnswer { SessionAnswerFooter(words: words) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(words.isAnswer ? "answer" : "agent-words")
    }

    /// The beginning of the answer: a long one, lifted whole, would be shrunk until nobody can read it.
    private var preview: some View {
        SessionMarkdown(blocks: Array(words.blocks.prefix(2)), model: model)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .frame(width: width > 24 ? width - 24 : nil)
            .frame(maxHeight: 360, alignment: .top)
            .clipped()
            .background(Color("bg3"))
    }
}

/// Copy and share, under a finished answer.
private struct SessionAnswerFooter: View {
    let words: SessionWords
    @State private var copied = 0
    @State private var showsTick = false

    var body: some View {
        HStack(spacing: 0) {
            Button { copy() } label: {
                Image(showsTick ? "lucide-check" : "lucide-copy")
                    .contentTransition(.opacity)
                    .padding(.leading, 17).padding(.trailing, 11)
                    .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
            }
            .accessibilityLabel(showsTick ? Text("Copied") : Text("Copy answer"))
            .accessibilityIdentifier("copy-answer")
            ShareLink(item: SessionPlainText(words.blocks).text) {
                Image("lucide-share")
                    .padding(.leading, 11).padding(.trailing, 17)
                    .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
            }
            .accessibilityLabel("Share answer")
            .accessibilityIdentifier("share-answer")
        }
        .buttonStyle(.plain)
        .font(.callout)
        .foregroundStyle(ZerosColor.quiet)
        // Full-size targets around small pictures, which stand at the text's edge and don't push the lines apart.
        .padding(.leading, -17).padding(.vertical, -8)
        .task(id: copied) {
            guard copied > 0 else { return }
            withAnimation { showsTick = true }
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { withAnimation { showsTick = false } }
        }
    }

    private func copy() {
        SessionPasteboard.copy(words.text)
        copied += 1
        AccessibilityNotification.Announcement(String(localized: "Copied")).post()
    }
}

/// What holding the agent's words offers.
struct SessionWordsMenu: View {
    let words: SessionWords
    let turn: SessionTurn?
    let model: SessionModel
    let isInChat: Bool

    var body: some View {
        Section {
            Button { SessionPasteboard.copy(words.text) } label: { Label("Copy", image: "lucide-copy") }
            Button { selectText() } label: { Label("Select text", image: "lucide-text-cursor") }
            ShareLink(item: SessionPlainText(words.blocks).text) { Label("Share…", image: "lucide-share") }
        }
        if words.isAnswer {
            Section {
                if isInChat, model.canWrite {
                    Button { model.openSideChat(from: words.id) } label: {
                        Label("Side chat from here", image: "lucide-message-square")
                    }
                }
                if let details {
                    Button { model.present("answer-details") { SessionDetailsSheet(details: details) } } label: {
                        Label("Details", image: "lucide-info")
                    }
                }
            }
        }
    }

    private var details: SessionDetails? {
        guard let turn else { return nil }
        let details = SessionDetails(turn, options: model.agentOptions)
        return details.isEmpty ? nil : details
    }

    private func selectText() {
        let text = SessionPlainText(words.blocks)
        model.present("select-text") {
            SessionSelectText(text: text, add: model.canWrite ? { words in
                model.sheet = nil
                model.composer.addQuote(words, answer: isInChat ? self.words.id : nil)
            } : nil)
        }
    }
}
