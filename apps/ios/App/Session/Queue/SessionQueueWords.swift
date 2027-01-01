import Foundation
import ZerosCore

/// What the queue card says: its title, the line under it and its button. Pure, so every state can be tested without a
/// screen.
nonisolated struct SessionQueueWords: Equatable {
    let title: String
    /// Why the messages wait, or what makes room when no more fit.
    let line: String
    let isReason: Bool
    let loads: Bool
    let isBad: Bool
    let button: String?

    static func blocks(_ face: SendQueueFace, isFull: Bool, openingID: String? = nil) -> Bool {
        face.wait != .agent || (isFull && face.count >= ChatSendQueue.limit) || (openingID != nil && openingID == face.first)
    }

    /// `why`: the words for a refusal. `isFull`: no further message may wait.
    init(_ face: SendQueueFace, why: String?, isFull: Bool, openingID: String? = nil) {
        title = sessionCounted("^[\(face.count) queued message](inflect: true)")
        // What needs you comes first. A wait that ends by itself gives way: only you can make room. While the first of
        // the twenty is on its way the card holds fewer, and then there is room in a moment.
        let full = isFull && face.count >= ChatSendQueue.limit && face.action == nil && !face.isBad
        let opening = face.wait == .agent && openingID != nil && openingID == face.first
        line = full ? String(localized: "Send or delete one before you add more.") : Self.reason(opening ? .workspace : face.wait, why: why)
        isReason = Self.blocks(face, isFull: isFull, openingID: openingID)
        loads = (face.loads || opening) && !full
        isBad = face.isBad
        button = face.wait == .refused(ChatSendQueue.missingModel) ? String(localized: "Choose a model") : face.action.map(Self.button)
    }

    private static func reason(_ wait: SendQueueFace.Wait, why: String?) -> String {
        switch wait {
        case .agent: String(localized: "Sends when the agent is done")
        case .files: String(localized: "Waiting for your files")
        case .refused("attachment_not_allowed"): String(localized: "Not allowed")
        case .refused("attachment_too_large"): String(localized: "Too large")
        case .refused("attachment_missing"): String(localized: "Not found")
        case .refused("attachment_failed"): String(localized: "Couldn’t upload")
        case .workspace: String(localized: "Waiting for the workspace")
        case .connection: String(localized: "Waiting for connection")
        case .maintenance: String(localized: "Waiting for Zeros")
        case .until(let time): sends(at: time)
        case .pausedByStop: String(localized: "Paused after Stop")
        case .pausedByError: String(localized: "Paused after an error")
        case .unconfirmed: String(localized: "Not sure if it arrived")
        case .refused: why ?? String(localized: "Couldn’t be sent")
        }
    }

    /// "Sends at 4:00 PM", with the day when it isn't today.
    private static func sends(at time: Date) -> String {
        let clock = time.formatted(date: .omitted, time: .shortened)
        if Calendar.current.isDateInToday(time) { return String(localized: "Sends at \(clock)") }
        return String(localized: "Sends on \(time.formatted(.dateTime.weekday(.wide))) at \(clock)")
    }

    private static func button(_ action: SendQueueFace.Action) -> String {
        switch action {
        case .resume: String(localized: "Resume")
        case .check: String(localized: "Check")
        case .retry: String(localized: "Try again")
        case .chooseAgent: String(localized: "Choose an agent")
        }
    }
}

/// What you can do with one waiting message.
nonisolated enum SessionQueueRowAction: Equatable {
    case sendNow(String), edit(String), top(String), copy(String), delete(String)
    /// `to`: its place in the phone's queue once it is taken out, as `ChatSendQueue.move` counts.
    case move(String, to: Int)
}

/// One message in the queue card, with what can be done with it now.
nonisolated struct SessionQueuedMessage: Identifiable, Equatable {
    let id: String
    let text: String
    let attachments: [String]
    /// It can change places with another one.
    let movable: Bool
    let canSendNow: Bool
    let canChange: Bool
    let canDelete: Bool
    let canGoFirst: Bool
    /// Where it stands in the phone's queue. The card leaves out messages the chat already draws, so this isn't its row.
    /// Nil for the one the server has.
    let place: Int?

    /// The words of its row. A photo or a file can go without any.
    var words: String { text.isEmpty ? attachments.formatted(.list(type: .and)) : text }

    /// The card's messages in their order: first those the server has while its workspace starts, which can only be
    /// copied, then the phone's own. The same messages that `SendQueueFace` counts.
    static func waiting(in queue: ChatSendQueue, _ now: SendQueueFace.Surroundings) -> [SessionQueuedMessage] {
        let shown = SendQueueFace.outgoing(queue, now).map(\.id)
        let own = queue.entries.enumerated().filter { !shown.contains($0.element.id) }
        let several = own.count(where: \.element.changeable) > 1
        let held = SendQueueFace.waitingForWorkspace(queue, now).map { [$0] + (queue.joined ?? []) } ?? []
        return held.map(SessionQueuedMessage.init(held:))
            + own.map { SessionQueuedMessage($0.element, at: $0.offset, in: queue, several: several) }
    }

    private init(held: ChatSendQueue.Delivered) {
        (id, text, attachments) = (held.id, held.text, held.attachments ?? [])
        (movable, canSendNow, canChange, canDelete, canGoFirst) = (false, false, false, false, false)
        place = nil
    }

    private init(_ entry: QueuedSend, at place: Int, in queue: ChatSendQueue, several: Bool) {
        (id, text, attachments) = (entry.id, entry.text, entry.attachments)
        canChange = entry.changeable
        movable = canChange && several
        canSendNow = entry.state == .waiting && !entry.steer && !entry.needsFiles && queue.needsResume != true
        canDelete = entry.editable
        canGoFirst = place > 0 && canSendNow && queue.entries[0].editable
        self.place = place
    }
}

nonisolated extension [SessionQueuedMessage] {
    /// The move that brings the row at `index` to the gap at `offset`, as Apple's lists count gaps. Nil where it would
    /// stay in its place.
    func move(from index: Int, to offset: Int) -> SessionQueueRowAction? {
        let target = offset > index ? offset - 1 : offset
        guard target != index, indices.contains(index), indices.contains(target) else { return nil }
        return .move(self[index].id, to: self[target].place ?? 0)
    }

    /// One place up or down, for VoiceOver. Only past a message that can move too: the others are on their way.
    func step(_ id: String, up: Bool) -> SessionQueueRowAction? {
        guard let index = firstIndex(where: { $0.id == id }), self[index].movable else { return nil }
        let next = up ? index - 1 : index + 1
        guard indices.contains(next), self[next].movable else { return nil }
        return move(from: index, to: up ? next : next + 1)
    }
}
