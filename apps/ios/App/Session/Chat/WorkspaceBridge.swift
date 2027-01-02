import Foundation
import ZerosCore

/// One workspace's live connection for everything that isn't a question or an approval (`LiveAskConnection` has those):
/// requests with an answer, and the workspace's own news. One socket serves every caller. It opens with the first
/// request or listener, comes back by itself while someone waits or listens, and closes once nobody has for a while.
actor WorkspaceBridge: WorkspaceRequests {
    private struct Waiter {
        let call: WorkspaceCall
        let answer: CheckedContinuation<CloudJSONValue, any Error>
        /// It left on the connection that is open now.
        var sent = false
    }

    private let open: @Sendable () async throws -> any BridgeSocket
    private let pause: @Sendable (Duration) async throws -> Void
    private let now: @Sendable () -> Date
    /// How long an unused connection stays open for the next request.
    private let idle: Duration
    private var waiting: [String: Waiter] = [:]
    private var listeners: [UUID: AsyncStream<WorkspaceNews>.Continuation] = [:]
    private var cutRevision = false
    /// The connection that is open and has said hello.
    private var socket: (any BridgeSocket)?
    private var running: Task<Void, Never>?
    private var resting: Task<Void, Never>?
    private var ended = false

    init(idle: Duration = .seconds(30), now: @escaping @Sendable () -> Date = { Date() },
         pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
         open: @escaping @Sendable () async throws -> any BridgeSocket) {
        self.idle = idle
        self.now = now
        self.pause = pause
        self.open = open
    }

    // MARK: Asking

    func request(_ op: String, _ params: [String: CloudJSONValue], timeout: Duration) async throws -> CloudJSONValue {
        try await send(.operation(op, params), timeout: timeout)
    }

    /// Sends any frame that is answered by its id. An operation gives its result, everything else the whole answer.
    func send(_ call: WorkspaceCall, timeout: Duration) async throws -> CloudJSONValue {
        guard !ended else { throw WorkspaceRequestFailure.unavailable }
        let id = UUID().uuidString.lowercased(), pause = pause
        let deadline = Task {
            guard (try? await pause(timeout)) != nil else { return }
            expire(id)
        }
        defer { deadline.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { answer in
                guard !Task.isCancelled else { return answer.resume(throwing: CancellationError()) }
                waiting[id] = Waiter(call: call, answer: answer)
                wake()
            }
        } onCancel: {
            Task { await self.settle(id, .failure(CancellationError())) }
        }
    }

    /// What the workspace says by itself, from now until the stream is let go. The connection stays open for it, and
    /// comes back when it breaks. It ends when this iPhone may not connect any more.
    func news() -> AsyncStream<WorkspaceNews> {
        let (stream, listener) = AsyncStream<WorkspaceNews>.makeStream()
        guard !ended else {
            listener.finish()
            return stream
        }
        let id = UUID()
        listeners[id] = listener
        listener.onTermination = { _ in Task { await self.leave(id) } }
        if socket != nil { listener.yield(.connected) }
        wake()
        return stream
    }

    /// Sign-out, or no more access: whoever waits is told, and nothing opens again.
    func close() {
        ended = true
        resting?.cancel()
        running?.cancel()
        socket?.close()
        socket = nil
        fail(.unavailable)
        finishListeners()
    }

    private func leave(_ id: UUID) {
        listeners[id] = nil
        restIfUnused()
    }

    private func expire(_ id: String) {
        settle(id, .failure(WorkspaceRequestFailure.noAnswer(mayHaveRun: waiting[id]?.sent == true)))
    }

    private func settle(_ id: String, _ result: Result<CloudJSONValue, any Error>) {
        waiting.removeValue(forKey: id)?.answer.resume(with: result)
        restIfUnused()
    }

    private func fail(_ failure: WorkspaceRequestFailure) {
        let all = waiting
        waiting = [:]
        for waiter in all.values { waiter.answer.resume(throwing: failure) }
    }

    private func finishListeners() {
        let all = listeners
        listeners = [:]
        for listener in all.values { listener.finish() }
    }

    private func tell(_ news: WorkspaceNews) {
        for listener in listeners.values { listener.yield(news) }
    }

    // MARK: The connection

    private var wanted: Bool { !ended && !(waiting.isEmpty && listeners.isEmpty) }

    /// Someone waits: use the open connection, or see to it that one opens.
    private func wake() {
        resting?.cancel()
        resting = nil
        if socket != nil {
            Task { await sendWaiting() }
        } else if running == nil {
            running = Task { await run() }
        }
    }

    /// Nobody waits or listens: close after a while.
    private func restIfUnused() {
        guard !wanted, running != nil, resting == nil else { return }
        let pause = pause, idle = idle
        resting = Task {
            guard (try? await pause(idle)) != nil else { return }
            rest()
        }
    }

    private func rest() {
        resting = nil
        guard !wanted else { return }
        // The run ends with its socket, or, while it waits to try again, with its task. A request that comes before it has
        // ended waits for the next connection.
        socket?.close()
        socket = nil
        running?.cancel()
    }

    /// Connects while someone wants it. A break is tried again after 1 s, doubling to a minute.
    private func run() async {
        var delay = Duration.seconds(1)
        while wanted, !Task.isCancelled {
            var asleep = false
            do {
                try await connectOnce { delay = .seconds(1) }
            } catch let refusal as CloudRefusal where refusal.code == LiveAskConnection.notRunning {
                // It may be started elsewhere, so a listener keeps looking; a request is told at once.
                asleep = true
                fail(.asleep)
            } catch is BridgeRefused {
                refuse(.unavailable)
            } catch is BridgeTicketInvalid {
                refuse(.unavailable)
            } catch CloudReadFailure.unavailable {
                refuse(.unavailable)
            } catch let refusal as CloudRefusal {
                refuse(.refused(code: refusal.code, message: ""))
            } catch {
                // Closed or unreachable for now: try again below, until each request's own time is up.
            }
            dropped()
            tell(.disconnected(asleep: asleep))
            guard wanted, !Task.isCancelled else { break }
            guard (try? await pause(delay)) != nil else { break }
            delay = min(delay * 2, .seconds(60))
        }
        running = nil
        // Someone came while the last connection was closing.
        if wanted { wake() }
    }

    /// Opening again would be refused again: whoever waits is told, and whoever listens hears no more.
    private func refuse(_ failure: WorkspaceRequestFailure) {
        fail(failure)
        finishListeners()
    }

    private func connectOnce(_ opened: () -> Void) async throws {
        let socket = try await open()
        guard wanted, !Task.isCancelled else { return socket.close() }
        defer { socket.close() }
        // A socket's receive doesn't end on cancel by itself: closing it does.
        try await withTaskCancellationHandler {
            while true {
                let data = try await socket.receive()
                try Task.checkCancellation()
                switch (try? WorkspaceFrame.parse(data)) ?? .ignored {
                case .ready:
                    guard self.socket == nil else {
                        // Said again on an open connection, the workspace's own line to its machine is a new one. What was
                        // on its way on the old one is lost, so a look is asked again. A change may also have waited for
                        // the new line, where it still runs: it keeps its time.
                        for (id, waiter) in waiting where waiter.sent && waiter.call.reads { waiting[id]?.sent = false }
                        tell(.connected)
                        await sendWaiting()
                        continue
                    }
                    try await socket.send(try WorkspaceCall.connected.encoded(id: UUID().uuidString.lowercased(), at: now()))
                    opened()
                    cutRevision = false
                    self.socket = socket
                    tell(.connected)
                    await sendWaiting()
                case .rejected: throw BridgeRefused()
                case let .answer(id, result):
                    if waiting[id]?.call.fields["op"] == "messages.window" {
                        cutRevision = result.objectValue?["cutRevision"] == .bool(true)
                    }
                    settle(id, .success(result))
                case let .refusal(id, code, message):
                    settle(id, .failure(WorkspaceRequestFailure.refused(code: code, message: message)))
                case .news(let news): tell(news)
                case .ignored: continue
                }
            }
        } onCancel: {
            socket.close()
        }
    }

    private func sendWaiting() async {
        guard let socket else { return }
        for id in waiting.filter({ !$0.value.sent }).keys {
            guard let call = waiting[id]?.call, waiting[id]?.sent == false else { continue }
            if call.fields["op"] == "turns.reset", call.fields["params"]?.objectValue?["expectedHistory"] != nil, !cutRevision {
                settle(id, .failure(WorkspaceRequestFailure.unavailable))
                continue
            }
            guard let text = try? call.encoded(id: id, at: now()) else {
                settle(id, .failure(WorkspaceRequestFailure.noAnswer(mayHaveRun: false)))
                continue
            }
            waiting[id]?.sent = true
            do {
                try await socket.send(text)
            } catch {
                // A socket error can follow delivery. Target changes reconcile against the checkout.
                if call.fields["op"] == "git.changeTarget" {
                    settle(id, .failure(WorkspaceRequestFailure.noAnswer(mayHaveRun: true)))
                } else {
                    waiting[id]?.sent = false
                }
                socket.close()
                return
            }
        }
    }

    /// The connection is gone. What only looks is asked again on the next one; a change may have been made already.
    private func dropped() {
        socket = nil
        for (id, waiter) in waiting where waiter.sent {
            if waiter.call.reads {
                waiting[id]?.sent = false
            } else {
                settle(id, .failure(WorkspaceRequestFailure.noAnswer(mayHaveRun: true)))
            }
        }
    }
}

/// Every workspace's connection on this iPhone, one each. Signing out, or losing a workspace, closes them.
@MainActor
final class WorkspaceBridges {
    private var bridges: [ChatCacheKey.Workspace: WorkspaceBridge] = [:]
    private let open: @Sendable (ChatCacheKey.Workspace) async throws -> any BridgeSocket

    init(open: @escaping @Sendable (ChatCacheKey.Workspace) async throws -> any BridgeSocket) { self.open = open }

    subscript(workspace: ChatCacheKey.Workspace) -> WorkspaceBridge {
        if let bridge = bridges[workspace] { return bridge }
        let open = open, bridge = WorkspaceBridge { try await open(workspace) }
        bridges[workspace] = bridge
        return bridge
    }

    /// Access to some workspaces is gone, or, without a test, to all of them.
    func close(where ended: (ChatCacheKey.Workspace) -> Bool = { _ in true }) {
        for (key, bridge) in bridges where ended(key) {
            bridges[key] = nil
            Task { await bridge.close() }
        }
    }
}
