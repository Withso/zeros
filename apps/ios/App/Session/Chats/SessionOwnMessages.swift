import SwiftUI
import ZerosCore

extension SessionModel {
    func showOwnMessages() { present("own-messages") { [self] in SessionOwnMessages(model: self) } }
}

nonisolated extension SessionRow {
    var isPersonalPrompt: Bool {
        isYours && !isHidden && parent == nil && fields["autoAction"]?.text == nil && fields["localFrom"]?.objectValue == nil
    }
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
            guard case .user(let text) = entry.content, page?.excludedPrompts.contains(entry.id) != true else { return nil }
            return Self(id: entry.id, text: text, date: entry.createdAt.map { Date(timeIntervalSince1970: Double($0) / 1000) })
        }
    }
}

/// Your messages in this chat, the newest at the bottom. A tap goes to that place in the chat.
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
        do {
            if model.isListed {
                let prompts = try await model.workspaces.sentMessages(model.key).map(SessionOwnMessage.init)
                let own = await mine(prompts)
                messages = try await visible(own)
                return
            }
        } catch {
            guard !Task.isCancelled else { return }
            if model.page == nil { failed = true; return }
        }
        messages = await mine(SessionOwnMessage.held(in: model.page))
    }

    func mine(_ candidates: [SessionOwnMessage]) async -> [SessionOwnMessage] {
        guard model.row?.isShared != false else { return candidates }
        let book = SessionSenderBook(key: model.key, reads: model.store.transport, cache: model.scope.cache, page: model.page?.read)
        await book.identify(candidates.map(\.id))
        let mine = book.mine.union(model.chat.mine)
        return candidates.filter { mine.contains($0.id) }
    }

    /// The index has no visibility flags. Check older matches too, stopping as soon as all are accounted for.
    func visible(_ own: [SessionOwnMessage]) async throws -> [SessionOwnMessage] {
        let page = model.page, snapshot = page?.read.snapshot
        var missing = Set(own.map(\.id))
        var shown = Set(SessionOwnMessage.held(in: page).map(\.id))
        missing.subtract(shown)
        missing.subtract(page?.excludedPrompts ?? [])
        var end = snapshot?.messageCount ?? model.store.metadata?.historyCache?.messageCount ?? 0
        while !missing.isEmpty && end > 0 {
            try Task.checkCancellation()
            let start = max(0, end - CloudHistoryRequest.rangeLimit)
            defer { end = start }
            if let snapshot, (start..<end).allSatisfy({ snapshot.rows[$0] != nil }) { continue }
            let older = try await model.workspaces.history(model.key, .range(chatId: model.key.chatID, fromIndex: start, toIndex: end))
            for row in older.rows where missing.remove(row.msgId) != nil {
                let message = SessionRow(id: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)
                if message.isPersonalPrompt { shown.insert(row.msgId) }
            }
        }
        return own.filter { shown.contains($0.id) }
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
