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

/// A chat's live questions and approvals, over the same bridge the Mac uses. It opens only while the screen asks for it
/// (a turn runs, or the chat shows a question), reconnects with a backoff while it is wanted, and drops everything
/// when it closes, since what the workspace still waits on is sent again on the next connect.
@MainActor @Observable
final class LiveAskConnection {
    private(set) var session: LiveAskSession?
    @ObservationIgnored private var socket: (any BridgeSocket)?
    @ObservationIgnored private let transport: any ShellTransport
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private let uuid: () -> UUID

    init(transport: any ShellTransport, now: @escaping () -> Date, uuid: @escaping () -> UUID) {
        self.transport = transport
        self.now = now
        self.uuid = uuid
    }

    /// What the agent waits on in this chat, oldest first.
    var asks: [LiveAsk] { session?.asks ?? [] }

    func state(of ask: LiveAsk) -> LiveAskSession.AnswerState? { session?.answers[ask.id] }

    /// Keeps the socket open until the task is cancelled. A workspace that refuses the phone, or can't be reached
    /// without waking it, ends the run; anything else retries after 1 s, doubling to a minute.
    func run(_ key: ChatCacheKey, agentId: String) async {
        var delay = Duration.seconds(1)
        while !Task.isCancelled {
            do {
                let socket = try await transport.openBridge(key.workspace)
                guard !Task.isCancelled else { socket.close(); break }
                self.socket = socket
                session = LiveAskSession(chatId: key.chatID, agentId: agentId)
                // A socket's receive doesn't end on cancel by itself: closing it does.
                try await withTaskCancellationHandler {
                    try await pump(socket) { delay = .seconds(1) }
                } onCancel: {
                    socket.close()
                }
            } catch is CancellationError {
                break
            } catch is BridgeRefused {
                break
            } catch is CloudRefusal {
                break
            } catch CloudReadFailure.unavailable {
                break
            } catch ShellError.missingFixture {
                break
            } catch {
                // Closed or unreachable: try again below.
            }
            closeSocket()
            guard !Task.isCancelled else { break }
            try? await Task.sleep(for: delay)
            delay = min(delay * 2, .seconds(60))
        }
        closeSocket()
        session = nil
    }

    private func pump(_ socket: any BridgeSocket, connected: () -> Void) async throws {
        while true {
            let data = try await socket.receive()
            try Task.checkCancellation()
            guard let frame = try? BridgeServerFrame.parse(data) else { continue }
            if frame == .rejected { throw BridgeRefused() }
            if case .ready = frame { connected() }
            for reply in session?.receive(frame) ?? [] {
                try await socket.send(reply.encoded(id: nextID(), at: now()))
            }
        }
    }

    /// Sends one answer. Nothing leaves while an earlier answer to the same ask is on its way.
    func answer(_ frame: BridgeClientFrame) {
        let requestId = nextID()
        guard let socket, let outgoing = session?.send(frame, requestId: requestId) else { return }
        let text = outgoing.encoded(id: requestId, at: now())
        Task {
            do {
                try await socket.send(text)
                try await Task.sleep(for: CloudBridge.answerTimeout)
            } catch {}
            // No word in time, or it never left: the card can be answered again.
            session?.timedOut(requestId)
        }
    }

    private func closeSocket() {
        socket?.close()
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
        task.maximumMessageSize = 4 << 20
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
