import Foundation
import ZerosCore

/// Whether the account stream proves a workspace's history, so returning to its screens can skip a read.
@MainActor protocol StreamCoverage: AnyObject {
    func coverage(of workspaceID: String) -> AccountStreamCoverage
}

/// The account's one foreground WebSocket. It opens only while a scene is active and the security stream offers it,
/// closes at once on backgrounding, and never polls. Notices only say what changed; the stores read it themselves.
@MainActor
final class AccountStreamConnection: StreamCoverage {
    private let auth: AuthSession
    private let config: NativeAuthConfig
    private let session: URLSession
    private let apply: @MainActor (AccountStreamEffect) -> Void
    private var follower = AccountStreamFollower()
    private var targets: [AccountStreamTarget] = []
    private var url: URL?
    private var active = false
    private var socket: URLSessionWebSocketTask?
    private var issued: AuthAccess?
    private var generation = 0
    private var attempt = 0
    private var revoked = 0
    private var reconnect: Task<Void, Never>?
    /// A socket is being opened now (not waiting out a backoff after one ended).
    private var connecting = false
    private var followTimer: Task<Void, Never>?
    private var stable: Task<Void, Never>?
    /// The socket is open and the server says its notices are complete. Until then, returning to a chat reads it.
    private(set) var isLive = false
    /// Refused in a way that trying again wouldn't change.
    private var gaveUp = false
    /// The app wants the socket and nothing complete comes from it now: what it shows of agents at work is what it last
    /// knew.
    var isAway: Bool { url != nil && active && !isLive && !gaveUp }

    init(auth: AuthSession, config: NativeAuthConfig, session: URLSession = .shared,
         apply: @escaping @MainActor (AccountStreamEffect) -> Void) {
        self.auth = auth
        self.config = config
        self.session = session
        self.apply = apply
    }

    /// The security stream's latest offer. `nil` ends any socket: the server stopped offering one.
    func offer(_ next: URL?) {
        guard next != url else { return }
        url = next
        restart()
    }

    func visible(_ isActive: Bool) {
        guard isActive != active else { return }
        active = isActive
        restart()
    }

    func follow(_ next: [AccountStreamTarget]) {
        targets = next
        handle(follower.follow(next, now: Date()))
    }

    /// The network is there again: no reason to wait until the next try.
    func networkReturned() {
        if active, url != nil, socket == nil, !connecting { restart() }
    }

    func stop() {
        url = nil
        restart()
    }

    /// Proven only by this socket's answers. Pending while a socket is on its way or about to open for the scene
    /// coming forward; nothing is proven while it waits out a backoff, gave up, or is not offered.
    func coverage(of workspaceID: String) -> AccountStreamCoverage {
        guard url != nil else { return .unproven }
        guard active else { return .pending }
        guard socket != nil || connecting else { return .unproven }
        return follower.coverage(of: workspaceID)
    }

    /// Whether this socket proves the workspace's live states now, so a chat it shows no turn for is idle. Nothing is
    /// proven while no socket is open: the states it published were cleared when it dropped.
    func provesLive(of workspaceID: String) -> Bool {
        guard url != nil, active, socket != nil else { return false }
        return follower.provesLive(of: workspaceID)
    }

    private func restart() {
        drop(announce: false)
        attempt = 0
        revoked = 0
        if active, url != nil { connect(rejected: nil) }
        apply(.coverageChanged)
    }

    private func drop(announce: Bool = true) {
        generation += 1
        connecting = false
        reconnect?.cancel()
        followTimer?.cancel()
        stable?.cancel()
        reconnect = nil
        followTimer = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        issued = nil
        if isLive || follower.ready { apply(.live([:])) }
        isLive = false
        gaveUp = false
        follower = AccountStreamFollower()
        _ = follower.follow(targets, now: Date())
        if announce { apply(.coverageChanged) }
    }

    private func connect(rejected: AuthAccess?) {
        guard active, let url else { return }
        let generation = generation
        connecting = true
        reconnect = Task { [weak self] in
            guard let self else { return }
            let access: AuthAccess
            do {
                if let rejected { access = try await self.auth.afterUnauthorized(rejected) }
                else { access = try await self.auth.access() }
            } catch {
                guard generation == self.generation else { return }
                self.connecting = false
                guard Self.worthRetrying(error) else { return self.giveUp() }
                self.retry(rejected: rejected)
                self.apply(.coverageChanged)
                return
            }
            guard generation == self.generation, !Task.isCancelled else { return }
            var request = URLRequest(url: url)
            request.setValue(self.config.header, forHTTPHeaderField: "X-Zeros-Client")
            request.setValue("Bearer " + access.bearer, forHTTPHeaderField: "Authorization")
            request.setValue(AccountStreamContract.subprotocol, forHTTPHeaderField: "Sec-WebSocket-Protocol")
            #if DEBUG
            request = TestServer.current?.reroute(request) ?? request
            #endif
            let socket = self.session.webSocketTask(with: request)
            self.socket = socket
            self.connecting = false
            self.issued = access
            self.follower.opened()
            socket.resume()
            self.receive(socket, generation: generation)
            self.ping(socket, generation: generation)
        }
    }

    private func receive(_ socket: URLSessionWebSocketTask, generation: Int) {
        Task { [weak self] in
            while true {
                let message: URLSessionWebSocketTask.Message
                do { message = try await socket.receive() } catch {
                    await self?.ended(socket, generation: generation)
                    return
                }
                guard let self, generation == self.generation else { return }
                let data: Data
                switch message {
                case .string(let text): data = Data(text.utf8)
                case .data(let bytes): data = bytes
                @unknown default: continue
                }
                guard let frame = try? AccountStreamServerFrame.parse(data) else {
                    socket.cancel(with: .protocolError, reason: nil)
                    return
                }
                if case .ready = frame { self.settled(generation) }
                self.handle(self.follower.receive(frame, now: Date()))
                self.isLive = self.follower.ready && self.follower.live
                switch frame {
                case .ready, .state, .subscribed, .removed: self.apply(.coverageChanged)
                default: break
                }
            }
        }
    }

    /// URLSession answers the server's pings without surfacing them, so the client checks the socket itself.
    private func ping(_ socket: URLSessionWebSocketTask, generation: Int) {
        Task { [weak self] in
            while true {
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                guard let self, generation == self.generation else { return }
                let alive = await withCheckedContinuation { continuation in
                    socket.sendPing { continuation.resume(returning: $0 == nil) }
                }
                guard generation == self.generation else { return }
                if !alive {
                    socket.cancel(with: .goingAway, reason: nil)
                    return
                }
            }
        }
    }

    private func settled(_ generation: Int) {
        stable?.cancel()
        stable = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(AccountStreamContract.stable)) } catch { return }
            guard let self, generation == self.generation else { return }
            self.attempt = 0
            self.revoked = 0
        }
    }

    private func ended(_ socket: URLSessionWebSocketTask, generation: Int) async {
        guard generation == self.generation else { return }
        let code = socket.closeCode.rawValue
        let status = (socket.response as? HTTPURLResponse)?.statusCode
        let issued = issued
        drop()
        guard active, url != nil else { return }
        if status == 400 { return giveUp() }
        // 4001: the server refused this session. Check authority now instead of waiting for the next socket.
        if code == 4001 || code == 4002 || code == AccountStreamContract.reauthRefused || status == 401 {
            if let issued {
                do { try await auth.socketClosed(code == AccountStreamContract.reauthRefused ? 4002 : code, using: issued) }
                catch where !Self.worthRetrying(error) {
                    if generation + 1 == self.generation { giveUp() }
                    return
                } catch {}
            }
            guard generation + 1 == self.generation else { return }
            revoked += 1
            if revoked == 1 {
                connect(rejected: issued)
                return
            }
        }
        retry(rejected: code == 4002 || code == AccountStreamContract.reauthRefused ? issued : nil)
    }

    /// The sign-in may work later: nobody answered, or the Keychain couldn't be used just now.
    private static func worthRetrying(_ error: any Error) -> Bool {
        NativeAccount.unreachable(error) || error as? AuthFailure == .storage
    }

    /// No socket and no retry: nothing will prove coverage until the scene, the network or the offer changes.
    private func giveUp() {
        gaveUp = true
        apply(.coverageChanged)
    }

    private func retry(rejected: AuthAccess?) {
        let base = min(60, pow(2, Double(attempt)))
        attempt = min(attempt + 1, 6)
        let delay = base * Double.random(in: 0.75...1.25)
        let generation = generation
        reconnect = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard let self, generation == self.generation else { return }
            self.connect(rejected: rejected)
        }
    }

    private func handle(_ effects: [AccountStreamEffect]) {
        for effect in effects {
            switch effect {
            case .send(let text):
                socket?.send(.string(text)) { _ in }
            case .followAt(let date):
                followTimer?.cancel()
                let generation = generation
                followTimer = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(max(0, date.timeIntervalSinceNow))) } catch { return }
                    guard let self, generation == self.generation else { return }
                    self.handle(self.follower.resumeFollow(now: Date()))
                }
            case .renew:
                let generation = generation
                Task { [weak self] in
                    guard let self else { return }
                    var token: String?
                    if let issued = self.issued, let fresh = try? await self.auth.afterUnauthorized(issued),
                       fresh.bearer != issued.bearer {
                        token = fresh.bearer
                        self.issued = fresh
                    }
                    guard generation == self.generation else { return }
                    self.handle(self.follower.renew(token: token, now: Date()))
                }
            default:
                apply(effect)
            }
        }
    }
}
