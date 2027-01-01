import Foundation

/// Until the files arrive the body is empty. After that every retry posts the same validated bytes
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
    /// The local sources stay with the row until acceptance, including while another turn runs.
    public var upload: WaitingUpload?
    /// A delayed message needs a read, even when the phone was offline at the tap.
    public var needsStopCount: Bool?
    public var expectedStopCount: String?
    public var startedWorkspace: Bool?
    public var needsFiles: Bool { upload != nil && body.isEmpty }
    public var fileFailure: String? {
        guard needsFiles, let upload else { return nil }
        for item in upload.items {
            switch item.state {
            case .tooLarge: return "attachment_too_large"
            case .notAllowed: return "attachment_not_allowed"
            case .notFound: return "attachment_missing"
            case .failed: return "attachment_failed"
            default: continue
            }
        }
        return nil
    }

    public init(upload: WaitingUpload, createdAt: Date) {
        self.upload = upload
        needsStopCount = true
        id = upload.id
        text = upload.text.sent.trimmingCharacters(in: .whitespacesAndNewlines)
        attachments = upload.items.map(\.name)
        body = Data()
        self.createdAt = createdAt
        state = .waiting
    }

    /// UTF-8 boundaries of the hidden transcript in a side chat. Kept locally for edits and new turns only.
    public fileprivate(set) var sideChatBreaks: [Int]?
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
    /// A timed or post-Compact continuation belongs to one turn until someone edits it.
    public fileprivate(set) var scheduledTurn: String?
    /// The words the server may already have under this id, for a message changed after a post without an answer.
    fileprivate var posted: Posted?

    /// Set for a changed message, for as long as what it took the place of can come back.
    public fileprivate(set) var replaced: Replaced?

    /// What the workspace took out of the chat to make room for a changed message.
    public struct Replaced: Codable, Sendable, Equatable {
        /// The message as it was, with everything that followed it.
        public let message: String
        /// The workspace's number for it, to ask for it again.
        public let reset: String

        public init(message: String, reset: String) {
            self.message = message
            self.reset = reset
        }
    }

    fileprivate struct Posted: Codable, Sendable, Equatable {
        let text: String
        let body: Data
        let attachments: [String]
        let sideChatBreaks: [Int]?
    }

    public init(_ pending: CloudPendingSend, id: String, text: String, attachments: [String] = [], createdAt: Date,
                notBefore: Date? = nil, scheduledTurn: String? = nil, replaced: Replaced? = nil, sideChatBreaks: [Int]? = nil) {
        self.id = id
        self.replaced = replaced
        self.notBefore = notBefore
        self.scheduledTurn = scheduledTurn
        body = pending.body
        self.sideChatBreaks = sideChatBreaks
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
        replaced = delivered.replaced
        sideChatBreaks = delivered.sideChatBreaks
    }

    private enum CodingKeys: String, CodingKey {
        case scheduledTurn
        case upload, needsStopCount, expectedStopCount, startedWorkspace
        case id, body, text, attachments, createdAt, state, reason, steer, queuedBody, spent, notBefore, posted, replaced, sideChatBreaks
    }

    // A queue saved by an earlier version has no attachment names.
    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        body = try container.decode(Data.self, forKey: .body)
        upload = try container.decodeIfPresent(WaitingUpload.self, forKey: .upload)
        needsStopCount = try container.decodeIfPresent(Bool.self, forKey: .needsStopCount)
        expectedStopCount = try container.decodeIfPresent(String.self, forKey: .expectedStopCount)
        startedWorkspace = try container.decodeIfPresent(Bool.self, forKey: .startedWorkspace)
        sideChatBreaks = try container.decodeIfPresent([Int].self, forKey: .sideChatBreaks)
        text = try container.decode(String.self, forKey: .text)
        attachments = try container.decodeIfPresent([String].self, forKey: .attachments) ?? []
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        state = try container.decode(State.self, forKey: .state)
        reason = try container.decodeIfPresent(String.self, forKey: .reason)
        steer = try container.decodeIfPresent(Bool.self, forKey: .steer) ?? false
        queuedBody = try container.decodeIfPresent(Data.self, forKey: .queuedBody)
        spent = try container.decodeIfPresent(Bool.self, forKey: .spent) ?? false
        notBefore = try container.decodeIfPresent(Date.self, forKey: .notBefore)
        scheduledTurn = try container.decodeIfPresent(String.self, forKey: .scheduledTurn)
        posted = try container.decodeIfPresent(Posted.self, forKey: .posted)
        replaced = try container.decodeIfPresent(Replaced.self, forKey: .replaced)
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

    /// The server may hold earlier words of this message under its id.
    public var mayHaveEarlierWords: Bool { posted != nil }

    /// You stopped it before the agent had it: it waits for your word, and holds nothing back meanwhile.
    public var wasStopped: Bool { state == .notSent && reason == ChatSendQueue.stoppedEarly }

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
        case 503 where code == "agent_credentials_unavailable" || code == "prompt_speed_unavailable": self = .refused(code!)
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

/// A tap on Send whose files are still on their way. It belongs to the same journal as the queue it will join.
public struct WaitingUpload: Codable, Sendable, Equatable {
    public enum Target: Codable, Sendable, Equatable {
        case message
        case queued(String, picked: Bool)
        case sent(String, picked: Bool? = nil)
        case answer(String)
    }

    public let id: String
    public let target: Target
    /// A new workspace's first message already has its identity before it reaches the chat.
    public let fromNewSession: Bool?
    public var text: ComposerText
    public var items: [ComposerItem]
    /// An interrupted queued edit still holds the original, but needs another tap on Save.
    /// Absent on older records, which are all sends in progress.
    public var needsSave: Bool?
    /// The last count known before Send, even if Photos still owns the only copy.
    public var stopCountAtTap: String?
    public let agent: CloudAgentID
    public let model: String?
    public let effort: String?
    public let speed: CloudPromptSpeed?
    public let permissionMode: CloudPromptPermissionMode?
    public let preamble: String?
    public let sideChatBreaks: [Int]?

    public init(target: Target, text: ComposerText, items: [ComposerItem], agent: CloudAgentID, model: String?,
                effort: String?, speed: CloudPromptSpeed? = nil, permissionMode: CloudPromptPermissionMode?,
                preamble: String?, sideChatBreaks: [Int]? = nil, firstMessageID: String? = nil) {
        id = firstMessageID ?? UUID().uuidString.lowercased()
        fromNewSession = firstMessageID == nil ? nil : true
        self.target = target
        self.text = text
        self.items = items
        self.agent = agent
        self.model = model
        self.effort = effort
        self.speed = speed
        self.permissionMode = permissionMode
        self.preamble = preamble
        self.sideChatBreaks = sideChatBreaks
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
        public var sideChatBreaks: [Int]?
        public var attachments: [String]?
        /// A steer can finish before the opening. Keep its receipt for Stop until that turn ends.
        public var latestJoin: CloudPromptReceipt?
        /// The account stream showed the agent at work on it.
        public var began: Bool?
        /// It is a changed message whose turn may still never start.
        public var replaced: QueuedSend.Replaced?

        /// Its place among the chat's messages.
        public var place: Int64 { Int64(sequence) ?? 1 }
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
        public var sideChatBreaks: [Int]?
        public let kind: Kind
        public let at: Date
    }

    public var upload: WaitingUpload?
    public private(set) var entries: [QueuedSend] = []
    public private(set) var pausedAfterStop = false
    /// A rejected wake needs an explicit Resume even if a new message joins the queue.
    public private(set) var needsResume: Bool?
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
    /// Stop can settle before the file arrives. Its eventual enqueue is still the earlier tap.
    private var stoppedUpload: String?

    public var uploadingMessage: String? {
        guard let upload, case .message = upload.target else { return nil }
        return upload.id
    }

    public var stopIDs: [String] { entries.map(\.id) + [uploadingMessage].compactMap { $0 } }

    /// The message this Stop was meant for. The epoch can advance before its final receipt or summary arrives.
    public struct StopTarget: Codable, Sendable, Equatable {
        public let id: String
        public let tapped: Date
        public var result: CloudPromptState?

        public init(id: String, tapped: Date) {
            self.id = id
            self.tapped = tapped
        }
    }

    public var stopTarget: StopTarget?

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
    /// Messages that a Stop ended, until it is known whether the agent had them.
    public private(set) var stopping: [Delivered]?
    /// Messages that went with Send now while another turn of this phone was there, until the agent has them. In the
    /// order they went.
    public private(set) var joined: [Delivered]?

    public init() {}

    /// Why the queue waits for Resume, when it does.
    public enum Pause: Sendable, Equatable { case stop, error }
    public var pause: Pause? { pausedAfterError == true ? .error : pausedAfterStop ? .stop : nil }

    /// How many messages may wait, as the card says it: the next one then stays in the field.
    public static let limit = 20
    public var isFull: Bool { entries.count >= Self.limit }

    /// Nothing waits, is on its way or still has to be read.
    public var isEmpty: Bool { upload == nil && entries.isEmpty && pendingStop == nil && unsettled.isEmpty }

    /// Nothing is worth keeping either: how the last turn ended is, because the card about it stays after a relaunch.
    public var holdsNothing: Bool { isEmpty && lastEnd == nil }

    /// Everything the server took whose receipt still has something to say, in the order it was taken.
    public var unsettled: [Delivered] {
        ([delivered, ending].compactMap { $0 } + (stopping ?? []) + (joined ?? [])).sorted { $0.place < $1.place }
    }

    /// The message to post now, if any. `busy`: the chat has a turn running or waiting that this phone did not start.
    /// A Send now message goes first and doesn't wait for the running turn; only a Stop on its way holds it.
    public func next(busy: Bool, at now: Date = Date()) -> QueuedSend? {
        guard pendingStop == nil else { return nil }
        if let steer = entries.first(where: { $0.steer && $0.state == .waiting }) { return steer }
        guard !busy, pause == nil, delivered == nil, let head, !head.needsFiles, head.state == .waiting, !head.waits(at: now) else { return nil }
        return head
    }

    /// The first in line. One you stopped before it began isn't in the line.
    public var head: QueuedSend? { entries.first { !$0.wasStopped && $0.fileFailure == nil } }

    /// When the first message may go, while it waits for a time of its own.
    public func wakes(after now: Date) -> Date? { head.flatMap { $0.waits(at: now) ? $0.notBefore : nil } }

    @discardableResult public mutating func cancelScheduled(unless turn: String? = nil) -> Bool {
        let count = entries.count
        entries.removeAll {
            guard $0.scheduledTurn != nil, $0.scheduledTurn != turn else { return false }
            return $0.state == .waiting || ($0.state == .notSent && $0.reason == CloudSendOutcome.creatorLoginRequired)
        }
        return entries.count != count
    }

    /// Send now while a turn runs. The message never reached the server (it is still waiting), so its saved request
    /// can still change: `body` is the same request marked as a steer, under the same id. Persist before posting.
    @discardableResult public mutating func sendNow(_ id: String, body: Data) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), !entries[index].needsFiles,
              entries[index].state == .waiting else { return false }
        if !entries[index].steer { entries[index].queuedBody = entries[index].body }
        entries[index].body = body
        entries[index].steer = true
        entries[index].notBefore = nil
        entries[index].scheduledTurn = nil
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

    /// A message the person sent resumes a queue paused by Stop, as on the Mac. `first`: the last turn once more, which
    /// goes before what waited behind it.
    public mutating func enqueue(_ send: QueuedSend, first: Bool = false) {
        guard !entries.contains(where: { $0.id == send.id }) else { return }
        cancelScheduled()
        // The chat was cut once more, so an earlier cut can't be undone any longer.
        if send.replaced != nil { dropReplaced() }
        if first || send.notBefore != nil {
            // What waited behind the turn that ended still waits behind its continuation.
            let posted = entries.lastIndex(where: { !$0.editable || $0.steer }).map { $0 + 1 } ?? 0
            entries.insert(send, at: posted)
        } else if let later = entries.firstIndex(where: { $0.notBefore != nil && $0.state == .waiting }) {
            // Words sent now don't wait for one that has a time.
            entries.insert(send, at: later)
        } else {
            entries.append(send)
        }
        pausedAfterStop = needsResume == true || stoppedUpload == send.id
        stoppedUpload = nil
        if upload?.id == send.id { upload = nil }
        pausedAfterError = nil
        lastEnd = nil
    }

    /// Mark the head, or a Send now message, as posted. Persist the result before the request leaves.
    @discardableResult public mutating func begin(_ id: String) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), id == head?.id || entries[index].steer,
              !entries[index].needsFiles, entries[index].state == .waiting else { return false }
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
    /// `held`: what the server has under this id. Only asked for when `mayHaveEarlierWords`.
    public mutating func confirm(_ id: String, receipt: CloudPromptReceipt?, held: CloudStoredPrompt? = nil, at now: Date) {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].state == .unconfirmed else { return }
        if let receipt, receipt.userMessageId == id {
            if let earlier = entries[index].posted, !Self.isSame(held, entries[index].body) {
                // It had gone out before you changed it. The turn that runs is the earlier one; your new words stay here
                // for you to decide, and go under an id of their own.
                started(Delivered(id: id, text: earlier.text, sequence: receipt.sequence, epoch: receipt.epoch,
                                  workspaceState: receipt.workspaceState, deliveredAt: now, body: earlier.body,
                                  sideChatBreaks: earlier.sideChatBreaks, attachments: earlier.attachments))
                entries[index].unsteer()
                entries[index].state = .notSent
                entries[index].reason = Self.changedTooLate
                entries[index].spent = true
                entries[index].posted = nil
                return
            }
            accept(index, receipt, at: now)
        } else {
            entries[index].state = .notSent
            entries[index].reason = Self.notReceived
            _ = entries[index].notReceived()
        }
    }

    private struct Prompt: Decodable, Equatable {
        let prompt: CloudJSONValue
        let speed: String?
    }

    /// Whether the server has these words, files and speed. The agent, the model and Send now may differ.
    private static func isSame(_ held: CloudStoredPrompt?, _ body: Data) -> Bool {
        guard let held = held.flatMap({ try? JSONEncoder().encode($0) }) else { return false }
        let prompts = [held, body].map { try? JSONDecoder().decode(Prompt.self, from: $0) }
        return prompts[0] != nil && prompts[0] == prompts[1]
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
        entries[index].posted = nil
        return true
    }

    /// An edit keeps the ID for a possible late receipt. Editing a waiting automatic continuation gives it a personal ID.
    @discardableResult public mutating func change(_ id: String, body: Data, text: String, attachments: [String],
                                                    sideChatBreaks: [Int]? = nil, upload: WaitingUpload? = nil, newID: String? = nil) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id }), entries[index].changeable else { return false }
        // `body` is the plain request: a Send now that was refused is an ordinary message again.
        entries[index].unsteer()
        // A read didn't find it, and yet it may arrive late: then the server has these words, not the new ones.
        if entries[index].reason == Self.notReceived, entries[index].posted == nil {
            let entry = entries[index]
            entries[index].posted = .init(text: entry.text, body: entry.body, attachments: entry.attachments,
                                         sideChatBreaks: entry.sideChatBreaks)
        }
        if let newID { entries[index].id = newID }
        entries[index].scheduledTurn = nil
        entries[index].body = body
        entries[index].upload = upload
        entries[index].sideChatBreaks = sideChatBreaks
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
        if entries.count == 1, needsResume == true { resume() }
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
        entries[index].scheduledTurn = nil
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
        stopFence = fence ?? stopIDs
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
        let fence = given ?? stopFence
        if let fence, waiting.contains(where: { !fence.contains($0) }) {
            resume()
        } else {
            stoppedUpload = uploadingMessage.flatMap { id in fence?.contains(id) == false ? nil : id }
            pausedAfterStop = !waiting.isEmpty || entries.contains(where: \.wasStopped)
        }
    }

    /// Stop ended every turn through `epoch`; queued messages stay and wait for Resume.
    public mutating func stopped(through epoch: String) {
        cancelScheduled()
        if let delivered, let ended = Int64(epoch), let started = Int64(delivered.epoch), started <= ended {
            self.delivered = nil
            stopping = (stopping ?? []) + [delivered]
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
        cancelScheduled()
        unsteer()
        if pendingStop != nil || fence != nil {
            pauseWaiting(fence: fence)
        } else {
            stoppedUpload = uploadingMessage
            if entries.contains(where: { $0.state == .waiting }) { pausedAfterStop = true }
        }
    }

    public mutating func workspaceStopped() {
        stopSeen()
        needsResume = true
    }

    public mutating func resume() {
        needsResume = nil
        stoppedUpload = nil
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

    /// What a read of the chat's receipts says about a message that the server took. `pausing`: what waits behind a turn
    /// that ended with an error waits for Resume, as on the Mac. `inChat`: whether the chat shows it, nil when that isn't
    /// known yet; a message that was stopped before the agent had it is in no chat.
    public mutating func observe(_ status: CloudPromptStatus, at now: Date = Date(), pausing: Bool = false,
                                 inChat: Bool? = true) {
        let id = status.receipt.userMessageId
        guard let turn = unsettled.first(where: { $0.id == id }), case .known(let state) = status.state, state.isTerminal else { return }
        let was = Tracked(id, in: self)
        // The server says "didn't start" for each turn of a workspace that failed, also for one the agent was at work on.
        let neverRan: String? = if turn.began == true {
            nil
        } else if status.startFailed {
            Self.startFailed
        } else {
            state == .failed && !status.begun ? Self.notDelivered : nil
        }
        let stopped = state == .cancelled && !status.startFailed && (status.cancelCause == nil || status.cancelCause == .person)
        forget(id)
        if let neverRan, let body = turn.body {
            // It never ran, and the chat may not even show it: it is a waiting message again, before the rest of the
            // queue, with the reason.
            comeBack(turn, body, neverRan)
            // Nothing was stopped: what waits stands behind the message that failed, not behind a Stop.
            if was == .ending { pausedAfterStop = false }
            return
        }
        // A turn the agent had since then is where the chat went on. The one that was stopped to change a message isn't.
        if !stopped || turn.began == true, let since = replacedAt, turn.deliveredAt > since { dropReplaced() }
        if stopped {
            if was == .delivered, pendingStop == nil {
                // Someone stopped it on another device: what waits behind it waits for Resume, as after a Stop from here.
                // The epoch that moved already did that for one it ended.
                unsteer()
                pauseWaiting()
            }
            if was != .stopping, was != .joined, pendingStop == nil { markStoppedElsewhere(id) }
            if turn.began != true, let body = turn.body {
                if inChat == false {
                    // It never reached the agent, so its words are nowhere else.
                    comeBack(turn, body, Self.stoppedEarly)
                    if entries.allSatisfy(\.wasStopped), delivered == nil { pausedAfterStop = true }
                } else if inChat == nil {
                    // Asked again once the chat is read.
                    stopping = (stopping ?? []) + [turn]
                }
            }
            return
        }
        let kind: TurnEnd.Kind? = switch state {
        case .failed: .failed
        case .interrupted: .interrupted
        case .cancelled: status.startFailed ? .failed : status.cancelCause == .workspaceSilent ? .workspaceSilent : .workspaceAsleep
        default: nil
        }
        // A message sent since is the way on: nothing is said about the turn before it.
        guard let kind, delivered == nil else { return }
        lastEnd = TurnEnd(id: id, text: turn.text, attachments: turn.attachments ?? [], body: turn.body,
                          sideChatBreaks: turn.sideChatBreaks, kind: kind, at: now)
        if pausing, entries.contains(where: { $0.state == .waiting }) {
            pausedAfterStop = false
            pausedAfterError = true
        }
    }

    private enum Tracked {
        case delivered, ending, stopping, joined

        init(_ id: String, in queue: ChatSendQueue) {
            self = queue.delivered?.id == id ? .delivered : queue.ending?.id == id ? .ending
                : queue.stopping?.contains { $0.id == id } == true ? .stopping : .joined
        }
    }

    /// The read had its say about this one.
    private mutating func forget(_ id: String) {
        if delivered?.id == id { delivered = nil }
        if ending?.id == id { ending = nil }
        stopping?.removeAll { $0.id == id }
        if stopping?.isEmpty == true { stopping = nil }
        joined?.removeAll { $0.id == id }
        if joined?.isEmpty == true { joined = nil }
    }

    /// One the server took and no agent ran is back in the queue, in the order they went.
    private mutating func comeBack(_ turn: Delivered, _ body: Data, _ reason: String) {
        guard !entries.contains(where: { $0.id == turn.id }) else { return }
        let back = QueuedSend(returned: turn, body: body, reason: reason)
        let place = entries.firstIndex { !$0.spent || $0.createdAt > back.createdAt } ?? entries.count
        entries.insert(back, at: place)
    }

    /// The account stream shows the agent at work: it has the message this phone started the turn with.
    public mutating func agentBegan() { if delivered?.began == nil { delivered?.began = true } }

    /// What a changed message took the place of, while that can still come back.
    public var replaced: QueuedSend.Replaced? {
        entries.lazy.compactMap(\.replaced).first ?? unsettled.lazy.compactMap(\.replaced).first
    }

    private var replacedAt: Date? {
        entries.first { $0.replaced != nil }?.createdAt ?? unsettled.first { $0.replaced != nil }?.deliveredAt
    }

    /// The changed message is here and not on its way: it was refused, or came back.
    public var replacementFailed: Bool { entries.contains { $0.replaced != nil && $0.state == .notSent } }

    /// The chat went on, or what was replaced is back. Returns whether there was something.
    @discardableResult public mutating func dropReplaced() -> Bool {
        guard replaced != nil else { return false }
        for index in entries.indices { entries[index].replaced = nil }
        delivered?.replaced = nil
        ending?.replaced = nil
        for index in stopping?.indices ?? 0..<0 { stopping?[index].replaced = nil }
        for index in joined?.indices ?? 0..<0 { joined?[index].replaced = nil }
        return true
    }

    /// Drops a message that came back though the chat shows it after all. Returns whether there was one.
    @discardableResult public mutating func dropStopped(shown: (String) -> Bool) -> Bool {
        let before = entries.count
        entries.removeAll { $0.wasStopped && shown($0.id) }
        if entries.isEmpty { pausedAfterStop = false }
        return entries.count != before
    }

    /// The reason of a message that a Stop ended before the agent had it.
    public static let stoppedEarly = "stopped_early"

    public static let missingAgent = "local_missing_agent"
    public static let missingModel = "local_missing_model"
    /// The reason of changed words whose earlier version had gone out.
    public static let changedTooLate = "changed_too_late"
    /// The reason of a message that a read didn't find on the server.
    public static let notReceived = "not_received"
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
        forget(delivered.id)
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
        // Until the agent has it, the phone keeps it: the workspace may never start.
        let taken = Delivered(id: entry.id, text: entry.text, sequence: receipt.sequence, epoch: receipt.epoch,
                              workspaceState: receipt.workspaceState, deliveredAt: now, body: entry.plainBody,
                              sideChatBreaks: entry.sideChatBreaks, attachments: entry.attachments, replaced: entry.replaced)
        if entry.steer, delivered != nil {
            delivered?.latestJoin = receipt
            joined = (joined ?? []) + [taken]
        } else { started(taken) }
    }

    private mutating func started(_ turn: Delivered) {
        ending = nil
        lastEnd = nil
        delivered = turn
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
        if let failed = entries.first(where: { $0.state == .notSent && !$0.wasStopped }) { self = .notSent(reason: failed.reason); return }
        if queue.pausedAfterStop { self = .pausedAfterStop(count: entries.count); return }
        if let stopped = entries.first(where: \.wasStopped) { self = .notSent(reason: stopped.reason); return }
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
        if !held, let head = queue.head,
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
