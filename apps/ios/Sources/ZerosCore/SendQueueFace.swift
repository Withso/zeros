import Foundation

/// What the queue card of the Session screen says about the messages that wait, and what its button does. Pure, so
/// every state can be tested without a screen. `SendCardStatus` says the same for the earlier screen.
public struct SendQueueFace: Sendable, Equatable {
    /// What the messages wait for.
    public enum Wait: Sendable, Equatable {
        /// The agent's turn.
        case agent
        case workspace, connection, files
        /// The server is being updated.
        case maintenance
        /// A time that you agreed to.
        case until(Date)
        /// Resume.
        case pausedByStop, pausedByError
        /// The phone doesn't know whether the first message arrived.
        case unconfirmed
        /// The server refused it, or the workspace didn't start: its reason.
        case refused(String?)
    }

    public enum Action: Sendable, Equatable {
        case resume, check, retry(String), chooseAgent(String)
    }

    /// How many messages the card holds, one that the server has and the workspace hasn't included.
    public let count: Int
    public let wait: Wait
    public let action: Action?
    /// The message the reason is about, or the next one to go.
    public let first: String?

    /// Something is on its way without you: the loader turns beside the words.
    public var loads: Bool {
        switch wait {
        case .workspace, .connection, .maintenance, .files: true
        case .agent, .until, .pausedByStop, .pausedByError, .unconfirmed, .refused: false
        }
    }

    /// The words are red.
    public var isBad: Bool {
        switch wait {
        case .unconfirmed, .refused: true
        case .agent, .workspace, .connection, .maintenance, .files, .until, .pausedByStop, .pausedByError: false
        }
    }

    /// What the chat and the phone are like now.
    public struct Surroundings: Sendable, Equatable {
        /// The phone reaches the server.
        public var online = true
        /// The server said that it is being updated.
        public var maintenance = false
        /// The chat's turn from the account stream; nil when idle or unknown.
        public var live: AccountStreamLiveState?
        /// The delivered message is in the transcript.
        public var inChat = false
        /// Something keeps the next message back: a turn, a Stop, a pause.
        public var held = true
        /// The phone is reading whether an unconfirmed message arrived.
        public var confirming = false
        /// The workspace's machine runs, as far as the phone knows.
        public var running = true
        /// This chat may go on with another agent: it has not run yet.
        public var canChooseAgent = false
        /// The phone's time.
        public var at = Date()

        public init() {}
    }

    /// A login can return on its own. Offer a switch only when another agent can take this message.
    public init?(_ queue: ChatSendQueue, _ now: Surroundings, canReplaceLogin: (String) -> Bool = { _ in false }) {
        let waiting = Self.waitingForWorkspace(queue, now)
        let shown = Self.outgoing(queue, now).map(\.id)
        let entries = queue.entries.filter { !shown.contains($0.id) }
        count = entries.count + (waiting == nil ? 0 : 1 + (queue.joined?.count ?? 0))
        guard count > 0 else { return nil }
        if let lost = entries.first(where: { $0.state == .unconfirmed }), !now.confirming {
            (wait, action, first) = (.unconfirmed, .check, lost.id)
        } else if queue.pause == nil, let failed = entries.first(where: { $0.fileFailure != nil }) {
            (wait, action, first) = (.refused(failed.fileFailure), nil, failed.id)
        } else if let failed = entries.first(where: { $0.state == .notSent && !$0.wasStopped })
                    ?? (waiting == nil && queue.pause != .stop && entries.allSatisfy(\.wasStopped) ? entries.first : nil) {
            wait = .refused(failed.reason)
            action = Self.recovery(failed, canChooseAgent: now.canChooseAgent, canReplaceLogin: canReplaceLogin)
            first = failed.id
        } else if let waiting {
            (wait, action, first) = (.workspace, nil, waiting.id)
        } else if entries.allSatisfy(\.wasStopped) {
            (wait, action, first) = (.pausedByStop, .resume, entries.first?.id)
        } else if !now.online {
            (wait, action, first) = (.connection, nil, entries.first?.id)
        } else if now.maintenance {
            (wait, action, first) = (.maintenance, nil, entries.first?.id)
        } else if let pause = queue.pause {
            wait = pause == .stop ? .pausedByStop : .pausedByError
            (action, first) = (.resume, entries.first?.id)
        } else if let head = queue.head, head.needsFiles {
            (wait, action, first) = (now.running ? .files : .workspace, nil, head.id)
        } else if let time = queue.wakes(after: now.at) {
            (wait, action, first) = (.until(time), nil, entries.first?.id)
        } else {
            let next = now.held ? entries.first : nil
            wait = next == nil && !now.running ? .workspace : .agent
            (action, first) = (nil, entries.first?.id)
        }
    }

    /// The message the server has while its workspace is still starting: it waits in the card, not in the chat.
    public static func waitingForWorkspace(_ queue: ChatSendQueue, _ now: Surroundings) -> ChatSendQueue.Delivered? {
        guard let delivered = queue.delivered, !now.inChat, now.live == nil || now.live == .queued,
              delivered.workspaceState != .known(.running) else { return nil }
        return delivered
    }

    /// Your messages the chat draws before the transcript has them, the ones still on their way at 80%. One that waits
    /// for the workspace, for the connection or for Zeros stands in the card instead.
    public static func outgoing(_ queue: ChatSendQueue, _ now: Surroundings) -> [OutgoingMessage] {
        // After a Stop a message stays where it stood until a read says what became of it. One whose workspace was still
        // starting stood in the card.
        let ended = (queue.stopping ?? []) + (queue.ending.map { [$0] } ?? [])
        var shown = ended.filter { $0.began == true || $0.workspaceState == .known(.running) }
            .map { OutgoingMessage(id: $0.id, text: $0.text) }
        if let delivered = queue.delivered, waitingForWorkspace(queue, now) == nil {
            shown.append(.init(id: delivered.id, text: delivered.text))
        }
        if waitingForWorkspace(queue, now) == nil { shown += (queue.joined ?? []).map { .init(id: $0.id, text: $0.text) } }
        let away = !now.online || now.maintenance
        let steering = queue.entries.filter {
            $0.steer && $0.state != .notSent && ($0.state != .unconfirmed || now.confirming) && !($0.state == .waiting && away)
        }
        shown += steering.map { .init(id: $0.id, text: $0.text, sending: true) }
        guard !now.held, now.online, !now.maintenance, now.running, let head = queue.head, !head.steer, !head.needsFiles,
              !head.waits(at: now.at) else { return shown }
        switch head.state {
        case .waiting, .sending: shown.append(.init(id: head.id, text: head.text, sending: true))
        case .unconfirmed where now.confirming: shown.append(.init(id: head.id, text: head.text, sending: true))
        case .unconfirmed, .notSent: break
        }
        return shown
    }

    /// The one button for a message that wasn't taken. None where the same message can't be taken any more: it can be
    /// changed, copied or deleted from its menu.
    private static func recovery(_ failed: QueuedSend, canChooseAgent: Bool, canReplaceLogin: (String) -> Bool) -> Action? {
        switch failed.reason {
        case "not_found", "http_403", "http_404", "mismatched_owner", "workspace_archived", "workspace_read_only",
             "conversation_deleted", "payload_too_large", "http_413", "workspace_creator_required":
            nil
        case CloudSendOutcome.creatorLoginRequired, "agent_login_required":
            canReplaceLogin(failed.id) ? .chooseAgent(failed.id) : nil
        case ChatSendQueue.missingModel, ChatSendQueue.missingAgent: .chooseAgent(failed.id)
        case "agent_credentials_unavailable": canChooseAgent ? .chooseAgent(failed.id) : .retry(failed.id)
        default: .retry(failed.id)
        }
    }
}
