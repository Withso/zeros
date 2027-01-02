import SwiftUI
import ZerosCore

/// Your message, or a teammate's with the name above it: a bubble at the right.
struct SessionMessageView: View {
    let message: SessionMessage
    /// The agent doesn't have it yet. It says so only by being lighter.
    let isOnItsWay: Bool
    let model: SessionModel
    @Environment(\.dynamicTypeSize) private var typeSize

    private var sender: String? { model.chat.senders[message.id] }

    var body: some View {
        VStack(spacing: 0) {
            content
            if let line = model.startNoticeLine(for: message.id) {
                Text(verbatim: line).boardFont(14).boardLine().foregroundStyle(ZerosColor.secondary)
                    .multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 2)
                    .padding(.top, SessionChatMetrics.gap)
                    .accessibilityIdentifier("skipped-submodules")
            }
        }
    }

    @ViewBuilder private var content: some View {
        if message.text == SessionPlan.attached {
            Group {
                if let plan = model.store.newChatPlan, plan.id == message.id {
                    NewChatPlanLine(transfer: plan)
                        .contextMenu { SessionMessageMenu(message: message, model: model) }
                } else {
                    messageBody
                }
            }
            .task(id: message.id) {
                guard model.store.newChatPlan == nil,
                      let plan = await NewChatPlan.read(model.key, cache: model.scope.cache),
                      plan.id == message.id, model.scope.authorizes(.chat(model.key)) else { return }
                model.store.newChatPlan = plan
            }
        } else {
            messageBody
        }
    }

    private var messageBody: some View {
        let isLarge = typeSize.isAccessibilitySize
        return VStack(alignment: .trailing, spacing: 5) {
            if let sender { name(sender) }
            if !message.attachments.isEmpty { SessionAttachments(attachments: message.attachments, model: model) }
            if !message.text.isEmpty {
                bubble(isLarge: isLarge)
                    .frame(maxWidth: isLarge ? .infinity : SessionChatMetrics.bubbleWidth, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .opacity(isOnItsWay ? 0.8 : 1)
        .animation(.easeOut(duration: 0.2), value: isOnItsWay)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(isOnItsWay ? "outgoing-message" : "message")
    }

    private func bubble(isLarge: Bool) -> some View {
        SessionFoldedText(text: message.text, sender: sender)
            .modifier(SessionBubble(isLarge: isLarge))
            .contextMenu { SessionMessageMenu(message: message, model: model) }
    }

    private func name(_ name: String) -> some View {
        HStack(spacing: 6) {
            Text(verbatim: name.prefix(1).uppercased())
                .boardFont(10, weight: .semibold, relativeTo: .footnote).foregroundStyle(ZerosColor.secondary)
                .padding(3).frame(minWidth: 18, minHeight: 18)
                .background(Color("bg4"), in: .circle)
                .accessibilityHidden(true)
            Text(verbatim: name).boardFont(13, relativeTo: .footnote).foregroundStyle(ZerosColor.secondary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("message-sender")
    }
}

extension SessionModel {
    func startNoticeLine(for id: String) -> String? {
        guard let notice = store.startNotice, let line = notice.line else { return nil }
        return (notice.firstID ?? firstStartMessage) == id ? line : nil
    }

    /// A workspace created without sending has no saved message ID. Its first
    /// receipt can arrive before history, including while a follow-up is queued.
    private var firstStartMessage: String? {
        if let page = chat.page {
            guard page.startsHere else { return nil }
            if let first = page.items.first(where: { if case .message = $0 { true } else { false } }) {
                return first.id
            }
        }
        let sender = store.sender
        if let first = (sender.unread + sender.queue.unsettled).first(where: { $0.sequence == "1" }) {
            return first.id
        }
        // Only a new, still unlisted chat can use the pending ID before acceptance.
        guard !store.created, store.metadata == nil, workspaces.isStarted(key),
              sender.newest == nil, sender.lastSequence == nil else { return nil }
        return sender.queue.head?.id
    }
}

struct SessionBubble: ViewModifier {
    let isLarge: Bool

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: isLarge ? SessionChatMetrics.bubbleRadiusLarge : SessionChatMetrics.bubbleRadius)
        return content
            // Half the extra line spacing belongs above the first line and below the last.
            .padding(.vertical, isLarge ? 14 : 11.35).padding(.horizontal, isLarge ? 18 : 14)
            .background {
                // Drawn over the chat's own ground, because the menu lifts the bubble off it.
                shape.fill(ZerosColor.canvas).overlay { shape.fill(ZerosColor.ink.opacity(0.06)) }
            }
            .contentShape(.contextMenuPreview, shape)
    }
}

/// What holding a message offers.
struct SessionMessageMenu: View {
    let message: SessionMessage
    let model: SessionModel

    var body: some View {
        Section {
            Button { SessionPasteboard.copy(message.text) } label: { Label("Copy", image: "lucide-copy") }
            Button { selectText() } label: { Label("Select text", image: "lucide-text-cursor") }
            ShareLink(item: message.text) { Label("Share…", image: "lucide-share") }
        } header: {
            if let sentAt = message.sentAt {
                Text(verbatim: SessionWhen().sent(Date(timeIntervalSince1970: Double(sentAt) / 1000)))
            }
        }
        // A teammate's words are theirs.
        if message.canEdit, model.canWrite, model.chat.senders[message.id] == nil {
            Section {
                Button { model.change(message) } label: {
                    Label("Edit and send again", image: "lucide-pencil")
                }
            }
        }
    }

    private func selectText() {
        let text = SessionPlainText(text: message.text)
        model.present("select-text") {
            SessionSelectText(text: text, add: model.canWrite ? { words in
                model.sheet = nil
                model.composer.addQuote(words)
            } : nil)
        }
    }
}

enum SessionPasteboard {
    /// What an agent wrote stays on this iPhone: it can hold keys and names, and other devices nearby share a pasteboard.
    static func copy(_ text: String) {
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true])
    }
}
