import Foundation

public struct AuthAccess: Sendable, Equatable {
    fileprivate let generation: UUID
    public let bearer: String
}

public actor AuthSession {
    private struct Access {
        let value: String
        let expiry: Date
        let me: CloudMeResponse
    }

    private let wire: NativeAuthWire
    private let vault: any AuthVault
    private let cache: any ChatCache
    private let now: @Sendable () -> Date
    private let signedOut: @Sendable () async -> Void
    private let events: (@Sendable (URLRequest) async throws -> SecurityEventEnd)?
    private var attempt: AuthorizationAttempt?
    private var current: Access?
    private var generation = UUID()
    private var needsRefresh = false
    private var flight: Task<Access, Error>?
    private var wake: Task<Void, Never>?
    private var transitioning = false

    public init(config: NativeAuthConfig, accessGroup: String, cache: any ChatCache,
                signedOut: @escaping @Sendable () async -> Void) {
        let network = NativeAuthNetwork()
        self.init(config: config, vault: KeychainAuthVault(group: accessGroup), cache: cache,
                  send: network.send, events: network.events, now: Date.init, sleep: { seconds in
                      try await Task.sleep(for: .seconds(seconds))
                  }, signedOut: signedOut)
    }

    init(config: NativeAuthConfig, vault: any AuthVault, cache: any ChatCache, send: @escaping @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse),
         events: (@Sendable (URLRequest) async throws -> SecurityEventEnd)? = nil,
         now: @escaping @Sendable () -> Date, sleep: @escaping @Sendable (TimeInterval) async throws -> Void,
         signedOut: @escaping @Sendable () async -> Void = {}) {
        wire = NativeAuthWire(config: config, send: send, sleep: sleep)
        self.vault = vault
        self.cache = cache
        self.now = now
        self.signedOut = signedOut
        self.events = events
    }

    public func begin(fresh: Bool = false) throws -> URL {
        let record = try vault.read()
        guard !transitioning, current == nil, record?.active == nil, record?.cleanup.isEmpty != false else { throw AuthFailure.busy }
        let next = AuthorizationAttempt(config: wire.config, now: now())
        attempt = next
        return next.start(wire.config, fresh: fresh)
    }

    public func cancel() { attempt = nil }

    public func complete(_ callback: URL) async throws -> CloudMeResponse {
        guard let attempt else { throw AuthFailure.callback }
        self.attempt = nil
        let code = try attempt.code(from: callback, scheme: wire.config.scheme, now: now())
        transitioning = true
        defer { transitioning = false }
        let reply = try await wire.grant(["grant_type": "authorization_code", "code": code,
                                          "code_verifier": attempt.verifier], refreshing: false)
        do {
            let hints = try reply.hints(config: wire.config)
            let me = try await wire.me(reply, expected: nil)
            let owner = ChatCacheKey.Account(environment: wire.config.environment, accountID: me.user.id)
            try await cache.activate(owner)
            let bound = BoundRefresh(account: owner, sub: hints.sub, sid: hints.sid, refresh: reply.refresh_token)
            try saveActive(bound)
            publish(reply, hints, me)
            return me
        } catch AuthFailure.clientDisabled {
            throw AuthFailure.clientDisabled
        } catch {
            try? await wire.revoke(reply.access_token, scope: .current)
            throw AuthFailure.binding
        }
    }

    public func restore() async throws -> CloudMeResponse? {
        guard !transitioning else { throw AuthFailure.busy }
        if let current { return current.me }
        guard var record = try vault.read() else { return nil }
        transitioning = true
        defer { transitioning = false }
        for owner in record.cleanup {
            try await cache.purge(owner)
        }
        record.cleanup.removeAll()
        let pending = record.pending
        record.pending.removeAll()
        // Claim the one retry durably before contacting the provider; never restore a pending login.
        try vault.write(record.empty ? nil : record)
        for item in pending {
            if let reply = try? await rotate(item.bound, retry: false), let hints = try? reply.hints(config: wire.config),
               hints.sub == item.bound.sub, hints.sid == item.bound.sid {
                try? await wire.revoke(reply.access_token, scope: item.scope)
            }
        }
        guard record.active != nil else { return nil }
        return try await refresh().me
    }

    private func saveActive(_ bound: BoundRefresh) throws {
        var record = try vault.read() ?? AuthRecord()
        record.active = bound
        try vault.write(record)
    }

    private func rotate(_ stored: BoundRefresh, retry: Bool = true) async throws -> TokenReply {
        try await wire.grant(["grant_type": "refresh_token", "refresh_token": stored.refresh], refreshing: retry)
    }

    private func publish(_ reply: TokenReply, _ hints: TokenReply.Hints, _ me: CloudMeResponse) {
        let expiry = Date(timeIntervalSince1970: hints.exp)
        current = Access(value: reply.access_token, expiry: expiry, me: me)
        needsRefresh = false
        wake?.cancel()
        let delay = expiry.timeIntervalSince(now()) - 60
        // A short-lived/malformed expiry hint must not spin a refresh loop. Access also checks on demand.
        if (0...31_622_400).contains(delay), delay > 0 {
            let issued = AuthAccess(generation: generation, bearer: reply.access_token)
            wake = Task { [weak self] in
                do {
                    try await Task.sleep(for: .seconds(delay))
                    _ = try await self?.afterUnauthorized(issued)
                } catch {}
            }
        }
    }

    public func access() async throws -> AuthAccess {
        guard !transitioning, let current else { throw AuthFailure.signedOut }
        if needsRefresh || flight != nil || current.expiry.timeIntervalSince(now()) <= 60 {
            return try await refreshedAccess()
        }
        return AuthAccess(generation: generation, bearer: current.value)
    }

    public func afterUnauthorized(_ rejected: AuthAccess) async throws -> AuthAccess {
        guard !transitioning, rejected.generation == generation, let current else { throw AuthFailure.signedOut }
        if current.value != rejected.bearer { return try await access() }
        return try await refreshedAccess()
    }

    private func refreshedAccess() async throws -> AuthAccess {
        let started = generation
        let fresh = try await refresh()
        guard started == generation, !transitioning, current?.value == fresh.value else { throw AuthFailure.signedOut }
        return AuthAccess(generation: started, bearer: fresh.value)
    }

    private func refresh() async throws -> Access {
        if let flight { return try await flight.value }
        guard let bound = try vault.read()?.active else { throw AuthFailure.signedOut }
        needsRefresh = true
        let task = Task { () throws -> Access in
            defer { flight = nil }
            let reply: TokenReply
            do { reply = try await rotate(bound) }
            catch AuthFailure.invalidGrant {
                try await forget(bound, pending: nil)
                throw AuthFailure.invalidGrant
            }
            let hints: TokenReply.Hints
            do {
                hints = try reply.hints(config: wire.config)
                guard hints.sub == bound.sub, hints.sid == bound.sid else { throw AuthFailure.binding }
            } catch {
                try? await wire.revoke(reply.access_token, scope: .current)
                try await forget(bound, pending: nil)
                throw AuthFailure.binding
            }
            var next = bound
            next.refresh = reply.refresh_token
            // Rotation is irreversible upstream. Commit before any more awaits or in-memory publication.
            try saveActive(next)
            let me: CloudMeResponse
            if let current { me = current.me }
            else {
                do {
                    me = try await wire.me(reply, expected: bound.account.accountID)
                } catch AuthFailure.clientDisabled {
                    try await forget(next, pending: nil)
                    throw AuthFailure.clientDisabled
                } catch let refusal as AuthHTTPError where refusal.status == 401 {
                    if try await wire.snapshotConfirmsRevocation(fresh: reply.access_token) {
                        try await forget(next, pending: nil)
                        throw AuthFailure.signedOut
                    }
                    throw AuthFailure.unavailable
                } catch AuthFailure.binding {
                    try? await wire.revoke(reply.access_token, scope: .current)
                    try await forget(next, pending: nil)
                    throw AuthFailure.binding
                }
                try await cache.activate(bound.account)
            }
            publish(reply, hints, me)
            return Access(value: reply.access_token, expiry: Date(timeIntervalSince1970: hints.exp), me: me)
        }
        flight = task
        return try await task.value
    }

    public func socketClosed(_ code: Int, using issued: AuthAccess) async throws {
        guard code == 4001 || code == 4002 else { return }
        try await checkAuthority(using: issued)
    }

    public func monitorForeground() async {
        guard let events, current != nil else { return }
        let started = generation
        var cursor: Int64?
        var delay: TimeInterval = 3
        while !Task.isCancelled, !transitioning, started == generation {
            do {
                let issued = try await access()
                guard issued.generation == started else { return }
                var request = URLRequest(url: wire.config.api.appending(path: "v1/auth/events"))
                request.setValue(wire.config.header, forHTTPHeaderField: "X-Zeros-Client")
                request.setValue("Bearer " + issued.bearer, forHTTPHeaderField: "Authorization")
                request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                if let cursor { request.setValue(String(cursor), forHTTPHeaderField: "Last-Event-ID") }
                let end = try await events(request)
                try Task.checkCancellation()
                if let next = end.cursor { cursor = next }
                if end.authorityHint { try await checkAuthority(using: issued) }
                if end.ready { delay = 3 }
            } catch {}
            guard !Task.isCancelled, started == generation else { return }
            do { try await wire.sleep(delay) } catch { return }
            delay = min(delay * 2, 60)
        }
    }

    private func checkAuthority(using issued: AuthAccess) async throws {
        guard !transitioning, issued.generation == generation, current != nil else { throw AuthFailure.signedOut }
        let fresh = try await refreshedAccess()
        guard try await wire.snapshotConfirmsRevocation(fresh: fresh.bearer),
              !transitioning, flight == nil, current?.value == fresh.bearer, generation == fresh.generation,
              let bound = try vault.read()?.active else { return }
        try await forget(bound, pending: nil)
        throw AuthFailure.signedOut
    }

    public func revokeOthers() async throws {
        let url = wire.config.api.appending(path: "v1/auth/sessions/revoke-others")
        let first = try await access()
        do { _ = try await wire.request(url, bearer: first.bearer, body: [:]) }
        catch let error as AuthHTTPError where error.status == 401 {
            let fresh = try await afterUnauthorized(first)
            _ = try await wire.request(url, bearer: fresh.bearer, body: [:])
        }
    }

    public func signOut(_ scope: AuthScope) async throws -> Bool {
        guard !transitioning else { throw AuthFailure.busy }
        transitioning = true
        defer { transitioning = false }
        if let flight { _ = try? await flight.value }
        guard var bound = try vault.read()?.active else { return true }
        var result: RevokeResult = .needsFreshBearer
        if let current, !needsRefresh, current.expiry.timeIntervalSince(now()) > 60 {
            result = await revoke(current.value, scope: scope)
        }
        if result == .needsFreshBearer {
            let reply: TokenReply
            do { reply = try await rotate(bound, retry: false) }
            catch AuthFailure.invalidGrant {
                try await forget(bound, pending: nil)
                return scope == .current
            } catch {
                try await forget(bound, pending: scope)
                return false
            }
            guard let hints = try? reply.hints(config: wire.config),
                  hints.sub == bound.sub, hints.sid == bound.sid else {
                try? await wire.revoke(reply.access_token, scope: .current)
                try await forget(bound, pending: nil)
                return false
            }
            bound.refresh = reply.refresh_token
            // Do not publish a bearer during sign-out. Even a storage failure must not skip revocation and purge.
            try? saveActive(bound)
            result = await revoke(reply.access_token, scope: scope)
        }
        try await forget(bound, pending: result == .transient ? scope : nil)
        return result == .revoked
    }

    private enum RevokeResult { case revoked, needsFreshBearer, transient, refused }

    private func revoke(_ bearer: String, scope: AuthScope) async -> RevokeResult {
        do {
            try await wire.revoke(bearer, scope: scope)
            return .revoked
        } catch let error as AuthHTTPError {
            if error.status == 401 { return .needsFreshBearer }
            return error.isTransient ? .transient : .refused
        } catch {
            return .transient
        }
    }

    private func forget(_ bound: BoundRefresh, pending: AuthScope?) async throws {
        let previousTransition = transitioning
        transitioning = true
        defer { transitioning = previousTransition }
        wake?.cancel()
        wake = nil
        current = nil
        generation = UUID()
        attempt = nil
        var record: AuthRecord
        do {
            record = try vault.read() ?? AuthRecord()
            record.active = nil
            record.cleanup.insert(bound.account)
            if let pending { record.pending.append(PendingRevoke(bound: bound, scope: pending)) }
            try vault.write(record)
        } catch {
            try? vault.write(nil)
            await signedOut()
            try await cache.purge(bound.account)
            throw AuthFailure.storage
        }
        await signedOut()
        try await cache.purge(bound.account)
        record.cleanup.remove(bound.account)
        try vault.write(record.empty ? nil : record)
    }
}
