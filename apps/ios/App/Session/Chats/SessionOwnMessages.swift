import SwiftUI
import ZerosCore

extension SessionModel {
    func showOwnMessages() { present("own-messages") { [self] in SessionOwnMessages(model: self) } }
}

/// Something a person wrote in the chat.
nonisolated struct SessionOwnMessage: Identifiable, Equatable, Sendable {
    let id: String
    let text: String
    let date: Date?

    init(id: String, text: String, date: Date?) {
        self.id = id
        // Two lines of it are shown, so line breaks count as spaces and the rest isn't kept.
        let words = text.prefix(600).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        self.text = words.isEmpty ? String(localized: "Photo or file") : words
        self.date = date
    }

    init(_ sent: CloudSentMessage) { self.init(id: sent.id, text: sent.text, date: sent.date) }

    /// Those in the part of the chat that the phone holds, for when the server can't be asked.
    static func held(in page: TranscriptPage?) -> [Self] {
        (page?.groups.flatMap(\.entries) ?? []).compactMap { entry in
            guard case .user(let text, _) = entry.content else { return nil }
            return Self(id: entry.id, text: text.visible, date: entry.createdAt.map { Date(timeIntervalSince1970: Double($0) / 1000) })
        }
    }
}

/// All messages people wrote in this chat, the newest at the bottom. A tap goes to that place in the chat.
struct SessionOwnMessages: View {
    let model: SessionModel
    /// Nil until they were read.
    @State private var messages: [SessionOwnMessage]?
    @State private var failed = false
    @State private var tries = 0
    @State private var opened = Date()

    var body: some View {
        SessionSheet(title: String(localized: "Your messages"), detents: [.fraction(0.68), .large]) {
            content.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .tint(ZerosColor.ink)
        .task(id: tries) { await read() }
        .accessibilityIdentifier("own-messages")
    }

    @ViewBuilder private var content: some View {
        if let messages {
            if messages.isEmpty { QuietScreen(line: "No messages yet") }
            else { SessionOwnMessageList(messages: messages, go: go) }
        } else if failed {
            QuietScreen(line: model.scope.chats.online ? "Couldn’t load your messages" : "You’re offline", button: "Try again") {
                failed = false
                tries += 1
            }
        } else {
            RunStream(phase: 0, since: opened).accessibilityElement().accessibilityLabel("Loading")
        }
    }

    private func read() async {
        guard messages == nil else { return }
        // One that was never sent isn't on the server.
        guard model.isListed else { return messages = SessionOwnMessage.held(in: model.page) }
        do {
            messages = try await model.workspaces.sentMessages(model.key).map(SessionOwnMessage.init)
        } catch {
            guard !Task.isCancelled else { return }
            let held = SessionOwnMessage.held(in: model.page)
            if held.isEmpty { failed = true } else { messages = held }
        }
    }

    private func go(_ message: SessionOwnMessage) {
        model.sheet = nil
        model.jump(to: message.id)
    }
}

private struct SessionOwnMessageList: View {
    let messages: [SessionOwnMessage]
    let go: (SessionOwnMessage) -> Void

    var body: some View {
        ScrollViewReader { list in
            List(messages) { message in
                Button { go(message) } label: { SessionOwnMessageRow(message: message) }
                    .buttonStyle(.plain)
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                    .id(message.id)
            }
            .listStyle(.insetGrouped)
            .contentMargins(.top, 8, for: .scrollContent)
            .onAppear { if let last = messages.last { list.scrollTo(last.id, anchor: .bottom) } }
        }
    }
}

private struct SessionOwnMessageRow: View {
    let message: SessionOwnMessage
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: message.text).font(.body).foregroundStyle(ZerosColor.ink)
                .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
            if let date = message.date {
                Text(verbatim: SessionDay.moment(date)).font(.subheadline).foregroundStyle(ZerosColor.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 10).frame(minHeight: 44)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Goes to this message in the chat")
    }
}
