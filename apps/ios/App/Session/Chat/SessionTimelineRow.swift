import Foundation
import ZerosCore

/// One thing in the chat with what only the screen knows about it.
nonisolated struct SessionTimelineRow: Identifiable, Equatable, Sendable {
    let item: SessionItem
    /// Your message, which the agent doesn't have yet.
    var isOnItsWay = false
    /// The quiet line under it: "Stopped by you".
    var stopped: String?
    /// What an answer took, for its details.
    var turn: SessionTurn?
    /// The files its turn changed.
    var changes: SessionTurnFiles?
    var showsFooter = false

    var id: String { item.id }

    /// The chat's rows and, after them, your messages that it doesn't have yet. A message keeps its id on the way into
    /// the chat, so its bubble stays the same one. `files`: what this iPhone sent along, which it can show at once.
    /// `above`: helpers that stand over the message field while they go on. The chat has their card once they are done.
    static func all(_ items: [SessionItem], turns: [String: SessionTurn] = [:], changes: [String: SessionTurnFiles] = [:], outgoing: [OutgoingMessage],
                    files: [String: [SessionAttachment]] = [:], stopped: [String: String] = [:],
                    above: Set<String> = []) -> [SessionTimelineRow] {
        var rows = (above.isEmpty ? items : items.compactMap { $0.without(above) }).compactMap { item -> SessionTimelineRow? in
            var row = SessionTimelineRow(item: item)
            if !stopped.isEmpty { row.stopped = stopped[item.id] }
            switch item {
            case .work(let work):
                row.changes = changes[work.id]
                if work.steps.isEmpty && row.changes == nil { return nil }
            case .words(let words) where words.isAnswer:
                row.turn = words.turn.flatMap { turns[$0] }
            case .message(let message) where !files.isEmpty:
                if let sent = files[message.id] { row = SessionTimelineRow(item: .message(message.showing(sent)), stopped: row.stopped) }
            default: break
            }
            return row
        }
        if let answer = rows.lastIndex(where: { if case .words(let words) = $0.item { words.isAnswer } else { false } }) {
            rows[answer].showsFooter = true
        }
        guard !outgoing.isEmpty else { return rows }
        let ids = Set(items.map(\.id))
        for message in outgoing where !ids.contains(message.id) {
            let sent = SessionMessage(id: message.id, text: message.text, attachments: files[message.id] ?? [], sentAt: nil,
                                      canEdit: false)
            if !sent.text.isEmpty || !sent.attachments.isEmpty {
                rows.append(SessionTimelineRow(item: .message(sent), isOnItsWay: message.sending, stopped: stopped[message.id]))
            }
        }
        return rows
    }
}

private nonisolated extension SessionItem {
    /// The same without the helpers in `above`, or nothing when no other is left.
    func without(_ above: Set<String>) -> SessionItem? {
        guard case .helpers(let card) = self, card.helpers.contains(where: { above.contains($0.id) }) else { return self }
        let left = card.helpers.filter { !above.contains($0.id) }
        return left.isEmpty ? nil : .helpers(SessionHelpers(id: card.id, helpers: left))
    }
}

private nonisolated extension SessionMessage {
    /// With the pictures this iPhone still has, so that they don't go and come again as the message arrives.
    func showing(_ sent: [SessionAttachment]) -> SessionMessage {
        guard sent.count == attachments.count else { return self }
        let shown = zip(attachments, sent).map { own, sent in
            SessionAttachment(id: own.id, name: own.name, mimeType: own.mimeType, isImage: own.isImage, bytes: own.bytes,
                              path: own.path, thumbnail: own.thumbnail ?? sent.thumbnail)
        }
        return SessionMessage(id: id, text: text, attachments: shown, sentAt: sentAt, canEdit: canEdit)
    }
}

/// Your messages on their way to the chat.
enum SessionOutgoing {
    static func messages(_ model: SessionModel) -> [OutgoingMessage] {
        let sender = model.store.sender
        let delivered = sender.queue.delivered?.id
        let items = model.chat.page?.items ?? []
        let inChat = delivered.map { id in items.contains { $0.id == id } } ?? false
        let outgoing = SendQueueFace.outgoing(sender.queue, sender.surroundings(inChat: inChat, running: !model.isAsleep))
        let unread = sender.unread.map { OutgoingMessage(id: $0.id, text: $0.text) }
        // The workspace can have one before the server said that it took it.
        return (unread + outgoing).filter { message in !items.contains { $0.id == message.id } }
    }

    /// Those of them that the server took, and when: a Stop's line stands under them too.
    static func taken(_ model: SessionModel) -> [SessionItem] {
        let sender = model.store.sender, shown = Set(messages(model).map(\.id))
        return (sender.unread + sender.queue.unsettled).filter { shown.contains($0.id) }.map { sent in
            .message(SessionMessage(id: sent.id, text: sent.text, attachments: [],
                                    sentAt: Int(sent.deliveredAt.timeIntervalSince1970 * 1000), canEdit: false))
        }
    }

    /// What was sent along with the messages on their way, by their id. It is read out of the saved requests, away from
    /// the screen, because one can hold several photos.
    static func bodies(_ queue: ChatSendQueue, of ids: [String]) -> [String: Data] {
        var bodies: [String: Data] = [:]
        for entry in queue.entries where ids.contains(entry.id) && !entry.attachments.isEmpty { bodies[entry.id] = entry.body }
        for sent in queue.unsettled where ids.contains(sent.id) && sent.attachments?.isEmpty == false { bodies[sent.id] = sent.body }
        return bodies
    }

    @concurrent nonisolated static func files(_ body: Data) async -> [SessionAttachment] {
        guard let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: body) else { return [] }
        return PromptAttachment.recover(request).attachments.map { file in
            var picture: String?
            if case .image(let data, let type) = file.content { picture = "data:\(type);base64,\(data.base64EncodedString())" }
            return SessionAttachment(id: file.id, name: file.name, mimeType: file.mimeType, isImage: picture != nil,
                                     bytes: file.size, path: nil, thumbnail: picture)
        }
    }
}
