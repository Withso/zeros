import Foundation
import Observation
import ZerosCore

/// One open bridge socket: text frames out, frames in, until it closes.
nonisolated protocol BridgeSocket: AnyObject, Sendable {
    func send(_ text: String) async throws
    /// The next frame; throws once the socket has closed.
    func receive() async throws -> Data
    func close()
}

/// The workspace refused the phone on this socket (`CONNECTION_REJECTED`): opening it again won't help.
nonisolated struct BridgeRefused: Error, Equatable {}

/// The connect answer named a socket the phone won't open (not `wss`): asking again gets the same one.
nonisolated struct BridgeTicketInvalid: Error, Equatable {}

/// A chat's live questions and approvals, over the same bridge the Mac uses. It opens only while the screen asks for it
/// (a turn runs, or the chat shows a question), reconnects with a backoff while it is wanted, and drops everything
/// when it closes, since what the workspace still waits on is sent again on the next connect.
@MainActor @Observable
final class LiveAskConnection {
    private(set) var session: LiveAskSession?
    @ObservationIgnored private var socket: (any BridgeSocket)?
    /// The run that owns the socket and session; a cancelled run never touches its replacement's.
    @ObservationIgnored private var owner = 0
    /// Answers whose write hasn't finished yet, by frame id.
    @ObservationIgnored private var writing: Set<String> = []
    /// What you chose and wrote on each question card, by ask id. A reconnect drops the cards and the workspace sends
    /// them again, so these outlive the socket; each goes once its question settles. Kept in memory only.
    @ObservationIgnored private var drafts: [String: QuestionDraft] = [:]
    /// When this phone first saw each ask, by ask id, for "Waiting for you · 1m". The workspace doesn't say when it
    /// asked; like the drafts, these outlive the socket and the screen, so reopening the chat doesn't restart the time.
    @ObservationIgnored private var seen: [String: Date] = [:]
    @ObservationIgnored private let transport: any ShellTransport
    @ObservationIgnored private let now: () -> Date
    /// The phone's own clock, for "Waiting for you · 1m", which the screen counts on against the time it shows. `now`
    /// stamps what is sent, and a test or the fixture can hold it still.
    @ObservationIgnored private let clock: () -> Date
    @ObservationIgnored private let uuid: () -> UUID

    init(transport: any ShellTransport, now: @escaping () -> Date, clock: @escaping () -> Date = Date.init,
         uuid: @escaping () -> UUID) {
        self.transport = transport
        self.now = now
        self.clock = clock
        self.uuid = uuid
    }

    /// What the agent waits on in this chat, oldest first.
    var asks: [LiveAsk] { session?.asks ?? [] }

    func state(of ask: LiveAsk) -> LiveAskSession.AnswerState? { session?.answers[ask.id] }

    func draft(for askID: String) -> QuestionDraft? { drafts[askID] }

    func keep(_ draft: QuestionDraft, for askID: String) { drafts[askID] = draft }

    /// When the ask was first seen here; the first call notes now.
    func firstSeen(_ askID: String) -> Date {
        if let date = seen[askID] { return date }
        let date = clock()
        seen[askID] = date
        return date
    }

    /// Keeps the socket open until the task is cancelled. A workspace that refuses the phone ends the run; one that is
    /// stopped is asked again later without waking it, in case it is started elsewhere; anything else retries after
    /// 1 s, doubling to a minute.
    func run(_ key: ChatCacheKey, agentId: String) async {
        owner += 1
        let run = owner
        var delay = Duration.seconds(1)
        var opened: (any BridgeSocket)?
        while !Task.isCancelled, owner == run {
            do {
                let socket = try await transport.openBridge(key.workspace)
                opened = socket
                guard !Task.isCancelled, owner == run else { break }
                self.socket = socket
                session = LiveAskSession(chatId: key.chatID, agentId: agentId)
                // A socket's receive doesn't end on cancel by itself: closing it does.
                try await withTaskCancellationHandler {
                    try await pump(socket, run: run) { delay = .seconds(1) }
                } onCancel: {
                    socket.close()
                }
            } catch is CancellationError {
                break
            } catch is BridgeRefused {
                break
            } catch is BridgeTicketInvalid {
                break
            } catch let refusal as CloudRefusal where refusal.code != Self.notRunning {
                break
            } catch CloudReadFailure.unavailable {
                break
            } catch ShellError.missingFixture {
                break
            } catch {
                // Closed, unreachable or stopped for now: try again below.
            }
            release(opened, run: run)
            opened = nil
            guard !Task.isCancelled, owner == run else { break }
            try? await Task.sleep(for: delay)
            delay = min(delay * 2, .seconds(60))
        }
        release(opened, run: run)
        if owner == run { session = nil }
    }

    /// The control plane's answer for a workspace that isn't running; it may be started from the Mac at any time.
    nonisolated static let notRunning = "cloud_workspace_not_running"

    private func pump(_ socket: any BridgeSocket, run: Int, connected: () -> Void) async throws {
        while true {
            let data = try await socket.receive()
            try Task.checkCancellation()
            guard owner == run else { throw CancellationError() }
            guard let frame = try? BridgeServerFrame.parse(data) else { continue }
            if frame == .rejected { throw BridgeRefused() }
            if case .ready = frame { connected() }
            if case let .settled(chat, askID) = frame, chat == nil || chat == session?.chatId {
                drafts[askID] = nil
                seen[askID] = nil
            }
            for reply in session?.receive(frame) ?? [] {
                try await socket.send(reply.encoded(id: nextID(), at: now()))
            }
        }
    }

    /// Sends one answer. Nothing leaves while an earlier answer to the same ask is on its way. The deadline starts
    /// when the answer is sent off, not when the write ends.
    func answer(_ frame: BridgeClientFrame) {
        let requestId = nextID()
        guard let socket, let outgoing = session?.send(frame, requestId: requestId) else { return }
        let text = outgoing.encoded(id: requestId, at: now())
        writing.insert(requestId)
        Task {
            do {
                try await socket.send(text)
                writing.remove(requestId)
            } catch {
                // It never left: the card can be answered again.
                writing.remove(requestId)
                session?.timedOut(requestId)
            }
        }
        Task {
            try? await Task.sleep(for: CloudBridge.answerTimeout)
            // A write still under way can't be allowed to land after a second answer: drop its socket, which
            // reconnects, and the workspace sends again what it still waits on.
            if writing.remove(requestId) != nil { socket.close() }
            // No word in time: the card can be answered again.
            session?.timedOut(requestId)
        }
    }

    /// Access to the chat is gone: the run stops, its socket closes, and what was written on its cards is forgotten.
    func invalidate() {
        owner += 1
        socket?.close()
        socket = nil
        session = nil
        writing = []
        drafts = [:]
    }

    /// Closes a socket; clears the shared state only when it is the current run's own.
    private func release(_ closing: (any BridgeSocket)?, run: Int) {
        closing?.close()
        guard owner == run, let closing, closing === socket else { return }
        socket = nil
        session?.reset()
    }

    private func nextID() -> String { uuid().uuidString.lowercased() }
}

/// A `URLSessionWebSocketTask` as a bridge socket.
nonisolated final class WebSocketBridge: BridgeSocket, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    init(url: URL, protocols: [String], session: URLSession = .shared) {
        task = session.webSocketTask(with: url, protocols: protocols)
        // The largest frame the workspace sends.
        task.maximumMessageSize = 16 << 20
        task.resume()
    }

    func send(_ text: String) async throws { try await task.send(.string(text)) }

    func receive() async throws -> Data {
        switch try await task.receive() {
        case .string(let text): Data(text.utf8)
        case .data(let data): data
        @unknown default: Data()
        }
    }

    func close() { task.cancel(with: .normalClosure, reason: nil) }
}
