import Foundation

/// A message of yours that is not in the chat yet. `body` is the exact validated request: every retry posts these bytes
/// under this id, and the server answers a repeat with the first receipt, so one tap makes at most one turn.
public struct QueuedSend: Codable, Sendable, Equatable, Identifiable {
    public enum State: String, Codable, Sendable {
        /// Never reached the server.
        case waiting
        /// Posted; no answer yet.
        case sending
        /// Posted, and the answer was lost. Only a read of the chat's receipts settles it.
        case unconfirmed
        /// The server refused it, or a read proved it never arrived.
        case notSent
    }

    public fileprivate(set) var id: String
    public fileprivate(set) var body: Data
    public fileprivate(set) var text: String
    /// Names of the photos and files sent with it.
    public fileprivate(set) var attachments: [String]
    public let createdAt: Date
    public fileprivate(set) var state: State
    /// The server's error code when it refused the message.
    public fileprivate(set) var reason: String?
    /// Send now: it goes ahead of the queue and joins the running turn (the server runs it next if it can't).
    public fileprivate(set) var steer = false
    /// The request as it was queued, kept while it is marked Send now, so a Stop can put it back unchanged.
    fileprivate var queuedBody: Data?
    /// The server took this message under its id and never ran it, so a retry needs an id of its own.
    public fileprivate(set) var spent = false
    /// It goes at this time and not before, and what stands behind it waits too.
    public fileprivate(set) var notBefore: Date?

    public init(_ pending: CloudPendingSend, id: String, text: String, attachments: [String] = [], createdAt: Date,
                notBefore: Date? = nil) {
        self.id = id
        self.notBefore = notBefore
        body = pending.body
        self.text = text
        self.attachments = attachments
        self.createdAt = createdAt
        state = .waiting
    }

    /// A message the server took and couldn't run, back in the queue with everything it had.
    fileprivate init(returned delivered: ChatSendQueue.Delivered, body: Data, reason: String) {
        id = delivered.id
        self.body = body
        text = delivered.text
        attachments = delivered.attachments ?? []
        createdAt = delivered.deliveredAt
        state = .notSent
        self.reason = reason
        spent = true
    }

    private enum CodingKeys: String, CodingKey {
        case id, body, text, attachments, createdAt, state, reason, steer, queuedBody, spent, notBefore
    }

    // A queue saved by an earlier version has no attachment names.
    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        body = try container.decode(Data.self, forKey: .body)
        text = try container.decode(String.self, forKey: .text)
        attachments = try container.decodeIfPresent([String].self, forKey: .attachments) ?? []
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        state = try container.decode(State.self, forKey: .state)
        reason = try container.decodeIfPresent(String.self, forKey: .reason)
        steer = try container.decodeIfPresent(Bool.self, forKey: .steer) ?? false
        queuedBody = try container.decodeIfPresent(Data.self, forKey: .queuedBody)
        spent = try container.decodeIfPresent(Bool.self, forKey: .spent) ?? false
        notBefore = try container.decodeIfPresent(Date.self, forKey: .notBefore)
    }

    fileprivate mutating func unsteer() {
        guard steer else { return }
        if let queuedBody { body = queuedBody }
        queuedBody = nil
        steer = false
    }

    /// A Send now that a Stop overtook on its way, now known not to have arrived, gets its queued bytes back. Returns
    /// whether it was one.
    fileprivate mutating func notReceived() -> Bool {
        guard !steer, let queuedBody else { return false }
        body = queuedBody
        self.queuedBody = nil
        return true
    }

    /// Only a message the server cannot hold may be edited or deleted.
    public var editable: Bool { state == .waiting || state == .notSent }

    /// Whether its words and its place may still change. A Send now is about to leave; one that was refused isn't.
    public var changeable: Bool { state == .notSent || (state == .waiting && !steer) }

    /// The request as it was queued, without what Send now added.
    public var plainBody: Data { queuedBody ?? body }

    func waits(at now: Date) -> Bool { state == .waiting && !steer && notBefore.map { $0 > now } == true }
}

/// What one post of a queued message proved.
public enum CloudSendOutcome: Sendable, Equatable {
    case accepted(CloudPromptReceipt)
    /// The request never reached the server.
    case neverLeft
    /// The server takes no messages for a short time, and saved nothing.
    case maintenance
    /// The server answered without saving it.
    case refused(String)
    /// It may or may not have been saved.
    case lost

    /// The reason for a message only its workspace's creator can unblock, by connecting the agent's account.
    public static let creatorLoginRequired = "creator_login_required"

    /// For a server answer other than success. `waitsForCreator`: the login it asks for is the creator's.
    public init(status: Int, code: String?, waitsForCreator: Bool = false) {
        switch status {
        case 409 where code == "agent_login_required" && waitsForCreator: self = .refused(Self.creatorLoginRequired)
        // The server holds an earlier version of this message: only a read says what became of it.
        case 409 where code == "prompt_conflict": self = .lost
        case 400, 403, 404, 409, 413, 422, 429: self = .refused(code ?? "http_\(status)")
        // Maintenance and a stale session answer before the message is saved.
        case 401, 426: self = .neverLeft
        case 503 where code == "maintenance": self = .maintenance
        case 503 where code == "agent_credentials_unavailable": self = .refused(code!)
        default: self = .lost
        }
    }

    public init(_ error: URLError.Code) {
        switch error {
        case .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed,
             .internationalRoamingOff, .callIsActive, .secureConnectionFailed, .serverCertificateUntrusted,
             .serverCertificateHasBadDate, .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot,
             .clientCertificateRejected, .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection:
            self = .neverLeft
        default: self = .lost
        }
    }
}

extension CloudPromptState {
    public var isTerminal: Bool {
        switch self {
        case .completed, .failed, .cancelled, .interrupted: true
        case .queued, .inboxed, .dispatching, .accepted: false
        }
    }
}

/// The phone's own queue for one chat, like the Mac's queued messages card: messages wait here while the agent works,
/// and go one at a time in order. Stop pauses it and keeps every message.
public struct ChatSendQueue: Codable, Sendable, Equatable {
    /// The turn this phone started last, until a read shows it ended.
    public struct Delivered: Codable, Sendable, Equatable {
        public let id: String
        public let text: String
        public let sequence: String
        public let epoch: String
        public let workspaceState: CloudResponseValue<CloudWorkspaceState>
        public let deliveredAt: Date
        /// What was sent, for a message that never ran: nil in a queue saved before this was kept.
        public var body: Data?
        public var attachments: [String]?
    }

    /// How the turn of a message this phone sent ended, when it wasn't the usual way.
    public struct TurnEnd: Codable, Sendable, Equatable {
        public enum Kind: String, Codable, Sendable {
            /// The agent ran and stopped with an error. The chat says which.
            case failed
            /// The workspace's program started again in the middle of it.
            case interrupted
            /// The workspace stopped answering, so the server ended the turn.
            case workspaceSilent
            /// The workspace went to sleep before the turn was over.
            case workspaceAsleep
        }

        public let id: String
        public let text: String
        public let attachments: [String]
        public let body: Data?
        public let kind: Kind
        public let at: Date
    }

    public private(set) var entries: [QueuedSend] = []
    public private(set) var pausedAfterStop = false
    public private(set) var delivered: Delivered?
    /// The epoch of a Stop this phone sent and has no answer for. It is saved before the Stop leaves, so a Stop the
    /// server took just before the app closed still holds the queue after a relaunch, until a read settles it.
    public private(set) var pendingStop: String?
    /// When you tapped that Stop, saved with it: an answer that only comes after a relaunch still places "Stopped by
    /// you" where you stopped. Nil for a Stop saved before this was kept.
    public private(set) var pendingStopAt: Date?
    /// The messages queued when this phone asked to stop, waiting or on their way. One typed after the Stop means "go
    /// on", so when the answer comes it doesn't pause the queue again; one that was on its way and comes back to wait
    /// is not new. Nil for a Stop seen from another device, or saved before this was kept: then everything waiting
    /// pauses.
    public private(set) var stopFence: [String]?
    /// When Stops from this phone took, newest last: the chat draws "Stopped by you" where each one landed. Kept with
    /// the queue, so it lasts while messages wait for Resume; nil in a queue saved before this was kept.
    public private(set) var stops: [Date]?
    /// The messages of this phone whose turns were stopped from another device, newest last.
    public private(set) var stopsElsewhere: [String]?
    /// The queue waits for Resume because the turn before it ended with an error.
    public private(set) var pausedAfterError: Bool?
    /// How the last turn ended, until the next message.
    public private(set) var lastEnd: TurnEnd?
    /// A turn that something other than this phone's Stop is ending, until a read says what.
    public private(set) var ending: Delivered?

    public init() {}

    /// Why the queue waits for Resume, when it does.
    public enum Pause: Sendable, Equatable { case stop, error }
    public var pause: Pause? { pausedAfterError == true ? .error : pausedAfterStop ? .stop : nil }

    /// How many messages may wait, as the card says it: the next one then stays in the field.
    public static let limit = 20
    public var isFull: Bool { entries.count >= Self.limit }

    public var isEmpty: Bool { entries.isEmpty && delivered == nil && pendingStop == nil }

    /// The message to post now, if any. `busy`: the chat has a turn running or waiting that this phone did not start.
    /// A Send now message goes first and doesn't wait for the running turn; only a Stop on its way holds it.
    public func next(busy: Bool, at now: Date = Date()) -> QueuedSend? {
        guard pendingStop == nil else { return nil }
        if let steer = entries.first(where: { $0.steer && $0.state == .waiting }) { return steer }
        guard !busy, pause == nil, delivered == nil, let head = entries.first, head.state == .waiting,
              !head.waits(at: now) else { return nil }
        return head
    }

    /// When the first message may go, while it waits for a time of its own.
    public func wakes(after now: Date) -> Date? { entries.first.flatMap { $0.waits(at: now) ? $0.notBefore : nil } }

    /// Send now while a turn runs. The message never reached the server (it is still waiting), so its saved request
    /// can still change: `body` is the same request marked as a steer, under the same id. Persist before posting.
    @discardableResult public mutating func sendNow(_ id: String, body: Data) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state == .waiting else { return false }
        if !entries[index].steer { entries[index].queuedBody = entries[index].body }
        entries[index].body = body
        entries[index].steer = true
        entries[index].notBefore = nil
        return true
    }

    /// Undoes a Send now whose save failed, if nothing has posted it since.
    public mutating func undoSendNow(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state == .waiting else { return }
        entries[index].unsteer()
    }

    /// A Stop ends the turn a Send now was meant for. One that hasn't gone yet becomes a plain queued message again, in
    /// its place, and waits for Resume like the rest. One on its way keeps the bytes it was sent with while it may have
    /// arrived; only once it is known not to have arrived does it get its queued bytes back and wait for Resume.
    private mutating func unsteer() {
        for index in entries.indices where entries[index].steer {
            if entries[index].editable { entries[index].unsteer() } else { entries[index].steer = false }
        }
    }

    /// A message the person sent resumes a queue paused by Stop, as on the Mac.
    public mutating func enqueue(_ send: QueuedSend) {
        guard !entries.contains(where: { $0.id == send.id }) else { return }
        if send.notBefore != nil {
            // What waited behind the turn that ended still waits behind its continuation.
            let posted = entries.lastIndex(where: { !$0.editable || $0.steer }).map { $0 + 1 } ?? 0
            entries.insert(send, at: posted)
        } else if let later = entries.firstIndex(where: { $0.notBefore != nil && $0.state == .waiting }) {
            // Words sent now don't wait for one that has a time.
            entries.insert(send, at: later)
        } else {
            entries.append(send)
        }
        pausedAfterStop = false
        pausedAfterError = nil
        lastEnd = nil
    }

    /// Mark the head, or a Send now message, as posted. Persist the result before the request leaves.
    @discardableResult public mutating func begin(_ id: String) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), index == 0 || entries[index].steer,
              entries[index].state == .waiting else { return false }
        entries[index].state = .sending
        return true
    }

    public mutating func settle(_ id: String, _ outcome: CloudSendOutcome, at now: Date) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        switch outcome {
        case .accepted(let receipt): accept(index, receipt, at: now)
        case .neverLeft, .maintenance:
            entries[index].state = .waiting
            if entries[index].notReceived() { pausedAfterStop = true }
        case .refused(let code):
            entries[index].state = .notSent
            entries[index].reason = code
            _ = entries[index].notReceived()
        case .lost: entries[index].state = .unconfirmed
        }
    }

    /// The answer to "did the server save this message?" for an unconfirmed one, from a complete read of the chat's
    /// receipts made after the post failed.
    public mutating func confirm(_ id: String, receipt: CloudPromptReceipt?, at now: Date) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state == .unconfirmed else { return }
        if let receipt, receipt.userMessageId == id {
            accept(index, receipt, at: now)
        } else {
            entries[index].state = .notSent
            entries[index].reason = "not_received"
            _ = entries[index].notReceived()
        }
    }

    /// Retry posts the same bytes under the same id. A message whose id the server has spent stays until `renew`.
    public mutating func retry(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state == .notSent,
              !entries[index].spent else { return }
        entries[index].state = .waiting
        entries[index].reason = nil
    }

    /// The same message under an id of its own, for one that the server took and never ran. `body` is the same request
    /// with that id. It waits in its old place.
    @discardableResult public mutating func renew(_ id: String, as fresh: String, body: Data) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state == .notSent, entries[index].spent,
              !entries.contains(where: { $0.id == fresh }) else { return false }
        entries[index].id = fresh
        entries[index].body = body
        entries[index].state = .waiting
        entries[index].reason = nil
        entries[index].spent = false
        return true
    }

    /// Changes a message in its place. Only one the server can't hold: `body` keeps the id, so that if an earlier version
    /// did arrive after all, the server sees one message and not two.
    @discardableResult public mutating func change(_ id: String, body: Data, text: String, attachments: [String]) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].changeable else { return false }
        // `body` is the plain request: a Send now that was refused is an ordinary message again.
        entries[index].unsteer()
        entries[index].body = body
        entries[index].text = text
        entries[index].attachments = attachments
        // One that was refused goes again once it is changed; a spent id still has to be renewed first.
        if !entries[index].spent {
            entries[index].state = .waiting
            entries[index].reason = nil
        }
        return true
    }

    /// Undoes a change whose save failed, if nothing has posted the message since. `id`: the one it has now.
    public mutating func restore(_ send: QueuedSend, at id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].editable else { return }
        entries[index] = send
    }

    /// Puts a waiting message at `place` in the queue, never ahead of one that has left the phone or is about to.
    public mutating func move(_ id: String, to place: Int) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].changeable else { return }
        entries[index].unsteer()
        let moved = entries.remove(at: index)
        let first = entries.lastIndex(where: { !$0.editable || $0.steer }).map { $0 + 1 } ?? 0
        entries.insert(moved, at: min(max(place, first), entries.count))
    }

    public mutating func remove(_ id: String) -> QueuedSend? {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].editable else { return nil }
        return entries.remove(at: index)
    }

    /// Takes back a message whose save failed, unless something has started posting it since. Only that message goes:
    /// whatever else changed while it saved stays. `wasPaused`: whether Stop held the queue before it was added.
    @discardableResult public mutating func withdraw(_ id: String, wasPaused: Bool, afterError: Bool = false) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state == .waiting,
              !entries[index].steer else { return false }
        entries.remove(at: index)
        if wasPaused { pausedAfterStop = true }
        if afterError { pausedAfterError = true }
        return true
    }

    /// Puts back a message whose removal couldn't be saved, at its place, but never ahead of one already posted.
    public mutating func putBack(_ send: QueuedSend, at index: Int) {
        guard !entries.contains(where: { $0.id == send.id }) else { return }
        let posted = entries.lastIndex(where: { !$0.editable }).map { $0 + 1 } ?? 0
        entries.insert(send, at: max(min(index, entries.count), posted))
    }

    /// Send now, or a change of mind: it no longer waits for its time.
    public mutating func forgetTime(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].editable else { return }
        entries[index].notBefore = nil
    }

    public mutating func moveToTop(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id }), index > 0, entries[index].state == .waiting,
              entries[0].editable else { return }
        entries.insert(entries.remove(at: index), at: 0)
    }

    /// Persist this before the Stop request leaves. `at`: when you tapped Stop. `fence`: what was queued at that tap, so
    /// a message sent while the Stop got under way still means "go on"; nil takes what is queued now.
    public mutating func requestStop(through epoch: String, at date: Date? = nil, fence: [String]? = nil) {
        pendingStop = epoch
        pendingStopAt = date
        stopFence = fence ?? entries.map(\.id)
    }

    /// Takes back a Stop whose save failed, unless an answer has settled it since.
    public mutating func withdrawStop(through epoch: String) {
        if pendingStop == epoch { clearPendingStop() }
    }

    private mutating func clearPendingStop() {
        pendingStop = nil
        pendingStopAt = nil
        stopFence = nil
    }

    /// Pause what waits, unless the person sent something after asking to stop: that resumes the queue, as Resume would.
    /// `fence`: what was queued when they asked, if not the pending Stop's.
    private mutating func pauseWaiting(fence given: [String]? = nil) {
        let waiting = entries.filter { $0.state == .waiting }.map(\.id)
        pausedAfterError = nil
        if let fence = given ?? stopFence, waiting.contains(where: { !fence.contains($0) }) {
            pausedAfterStop = false
        } else {
            pausedAfterStop = !waiting.isEmpty
        }
    }

    /// Stop ended every turn through `epoch`; queued messages stay and wait for Resume.
    public mutating func stopped(through epoch: String) {
        if let delivered, let ended = Int64(epoch), let started = Int64(delivered.epoch), started <= ended {
            self.delivered = nil
        }
        unsteer()
        pauseWaiting()
        if let pendingStop, let asked = Int64(pendingStop), let ended = Int64(epoch), asked <= ended {
            clearPendingStop()
        }
    }

    /// Settles the pending Stop from the chat's current epoch. If the epoch moved past it, the Stop took. If not, it never
    /// arrived: it is not sent again, because a newer turn may be running by now, and what waits stays for Resume.
    public mutating func settleStop(epoch: String) {
        observe(epoch: epoch)
        guard pendingStop != nil else { return }
        unsteer()
        pauseWaiting()
        clearPendingStop()
    }

    /// The stream shows a Stop under way in this chat, from any device: what waits waits for Resume. `fence`: what was
    /// queued when this phone's Stop was tapped, so one sent since goes on.
    public mutating func stopSeen(fence: [String]? = nil) {
        unsteer()
        if pendingStop != nil || fence != nil {
            pauseWaiting(fence: fence)
        } else if entries.contains(where: { $0.state == .waiting }) {
            pausedAfterStop = true
        }
    }

    public mutating func resume() {
        pausedAfterStop = false
        pausedAfterError = nil
    }

    /// The person put the card about the last turn away, or answered it.
    public mutating func forgetEnd() { lastEnd = nil }

    /// The last turn's end, back after a retry whose save failed.
    public mutating func bringBack(_ end: TurnEnd) { if lastEnd == nil { lastEnd = end } }

    /// A Stop from this phone took at `date`. Only the newest few are kept.
    public mutating func markStopped(at date: Date) {
        stops = Array(((stops ?? []) + [date]).suffix(Self.keptStops))
    }

    static let keptStops = 20

    /// The delivered turn's status, from a read of the chat's receipts. `pausing`: what waits behind a turn that ended
    /// with an error waits for Resume, as on the Mac.
    public mutating func observe(_ status: CloudPromptStatus, at now: Date = Date(), pausing: Bool = false) {
        let id = status.receipt.userMessageId
        guard let turn = [delivered, ending].compactMap({ $0 }).first(where: { $0.id == id }),
              case .known(let state) = status.state, state.isTerminal else { return }
        // Something else had ended its epoch: only now the server says what.
        let endedElsewhere = ending?.id == id
        if endedElsewhere { ending = nil } else { delivered = nil }
        let neverRan = status.startFailed ? Self.startFailed : state == .failed && !status.begun ? Self.notDelivered : nil
        if let neverRan, let body = turn.body {
            // It never ran, and the chat may not even show it: it is a waiting message again, first in the queue, with
            // the reason.
            if !entries.contains(where: { $0.id == id }) {
                entries.insert(QueuedSend(returned: turn, body: body, reason: neverRan), at: 0)
                // Nothing was stopped: what waits stands behind the message that failed, not behind a Stop.
                if endedElsewhere { pausedAfterStop = false }
            }
            return
        }
        let kind: TurnEnd.Kind? = switch state {
        case _ where neverRan != nil: .failed
        case .failed: .failed
        case .interrupted: .interrupted
        case .cancelled:
            switch status.cancelCause {
            case .workspaceSilent: .workspaceSilent
            case .workspaceAsleep: .workspaceAsleep
            case .person, nil: nil
            }
        default: nil
        }
        guard let kind else {
            guard state == .cancelled, pendingStop == nil else { return }
            markStoppedElsewhere(id)
            // Someone stopped it on another device: what waits behind it waits for Resume, as after a Stop from here. The
            // epoch that moved already did that for one it ended.
            if !endedElsewhere {
                unsteer()
                pauseWaiting()
            }
            return
        }
        // A message sent since is the way on: nothing is said about the turn before it.
        guard delivered == nil else { return }
        lastEnd = TurnEnd(id: id, text: turn.text, attachments: turn.attachments ?? [], body: turn.body, kind: kind, at: now)
        if pausing, entries.contains(where: { $0.state == .waiting }) {
            pausedAfterStop = false
            pausedAfterError = true
        }
    }

    /// The reason of a message whose workspace didn't start.
    public static let startFailed = "workspace_start_failed"
    /// The reason of a message that the workspace turned away before any agent ran it.
    public static let notDelivered = "not_delivered"

    private mutating func markStoppedElsewhere(_ id: String) {
        stopsElsewhere = Array(((stopsElsewhere ?? []) + [id]).suffix(Self.keptStops))
    }

    /// The chat's current epoch from a read. Only a Stop moves it, from this phone or another device, and it ends every
    /// turn of an older epoch, the delivered one included, even when its receipt no longer says so. Messages waiting
    /// behind that turn then wait for Resume, as after this phone's own Stop.
    public mutating func observe(epoch: String) {
        guard let current = Int64(epoch) else { return }
        if let pendingStop, let asked = Int64(pendingStop), current > asked { stopped(through: pendingStop) }
        guard let delivered, let started = Int64(delivered.epoch), current > started else { return }
        stopped(through: delivered.epoch)
        // Not this phone's Stop: a person on another device, or the server. The turn's own receipt will say.
        ending = delivered
    }

    /// After a relaunch nothing is in flight: a post that had no answer may have arrived.
    public mutating func restored() {
        for index in entries.indices where entries[index].state == .sending { entries[index].state = .unconfirmed }
    }

    private mutating func accept(_ index: Int, _ receipt: CloudPromptReceipt, at now: Date) {
        let entry = entries.remove(at: index)
        // A Send now joins the turn this phone started. The server completes a steer once the agent takes it, so that
        // turn, not the steer's receipt, still decides when the queue may go on.
        if entry.steer, delivered != nil { return }
        ending = nil
        lastEnd = nil
        delivered = Delivered(id: entry.id, text: entry.text, sequence: receipt.sequence, epoch: receipt.epoch,
                              workspaceState: receipt.workspaceState, deliveredAt: now, body: entry.body,
                              attachments: entry.attachments)
    }
}

/// A message drawn in the chat before the transcript has it.
public struct OutgoingMessage: Sendable, Equatable, Identifiable {
    public let id: String
    public let text: String
    /// Not yet answered by the server: the bubble says "Sending…" under it, as on the board.
    public var sending = false

    public init(id: String, text: String, sending: Bool = false) {
        self.id = id
        self.text = text
        self.sending = sending
    }
}

/// What the queue card above the composer says, most urgent first.
public enum SendCardStatus: Sendable, Equatable {
    case unconfirmed
    case notSent(reason: String?)
    case pausedAfterStop(count: Int)
    case offline(count: Int)
    case starting(since: Date)
    case queued(count: Int)

    /// `live`: the chat's turn state from the account stream, nil when unknown or idle. `inChat`: the delivered
    /// message is in the transcript. `held`: something keeps the next message back (a turn, a Stop, a pause). When
    /// nothing does, the first message is on its way now and shows in the chat, not in the card. `confirming`: the phone
    /// is reading whether an unconfirmed message arrived, so it still shows as sending rather than as a warning.
    public init?(_ queue: ChatSendQueue, online: Bool, live: AccountStreamLiveState?, inChat: Bool, held: Bool = true,
                 confirming: Bool = false) {
        let entries = queue.entries
        if !confirming, entries.contains(where: { $0.state == .unconfirmed }) { self = .unconfirmed; return }
        if let failed = entries.first(where: { $0.state == .notSent }) { self = .notSent(reason: failed.reason); return }
        if queue.pausedAfterStop { self = .pausedAfterStop(count: entries.count); return }
        if !online && entries.contains(where: { $0.state == .waiting }) { self = .offline(count: entries.count); return }
        let waiting = held ? entries.count : entries.dropFirst().count
        if waiting == 0 {
            // A running workspace takes the message at once; only a machine that is still starting makes it wait.
            guard let delivered = queue.delivered, !inChat, live == nil || live == .queued,
                  delivered.workspaceState != .known(.running) else { return nil }
            self = .starting(since: delivered.deliveredAt)
            return
        }
        self = .queued(count: waiting)
    }

    /// The message this phone is sending now, or sent and the chat doesn't show yet: drawn in the chat at once, as on
    /// the Mac, instead of waiting for the transcript to catch up.
    public static func outgoing(_ queue: ChatSendQueue, held: Bool, confirming: Bool = false) -> [OutgoingMessage] {
        var shown: [OutgoingMessage] = []
        if let delivered = queue.delivered { shown.append(.init(id: delivered.id, text: delivered.text)) }
        if !held, let head = queue.entries.first,
           head.state == .waiting || head.state == .sending || (confirming && head.state == .unconfirmed) {
            shown.append(.init(id: head.id, text: head.text, sending: true))
        }
        return shown
    }
}

/// Where queued messages are kept. A write returns only once it is durable: a message is saved here, with its id,
/// before it is posted.
public protocol SendJournal: Sendable {
    func sendQueue(_ chat: ChatCacheKey) async throws -> ChatSendQueue
    func save(_ queue: ChatSendQueue, for chat: ChatCacheKey) async throws
    /// Chats of this account with anything queued or delivered, so their queues can go on after a relaunch.
    func chatsWithSends(_ account: ChatCacheKey.Account) async throws -> [ChatCacheKey]
}
