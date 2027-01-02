import CryptoKit
import Foundation

public struct AuthAccess: Sendable, Equatable {
    fileprivate let generation: UUID
    public let bearer: String
}

/// How a sign-out ended on the server's side. This device ends up signed out in every case, even when the server
/// couldn't be reached.
public enum AuthSignOut: Sendable, Equatable {
    case revoked
    /// The server couldn't be reached: the app sends it again at each launch until the server answers.
    case owed
    case refused

    fileprivate init(_ result: AuthSession.RevokeResult) {
        switch result {
        case .revoked: self = .revoked
        case .transient: self = .owed
        case .needsFreshBearer, .refused: self = .refused
        }
    }
}

/// What the Account screen says about this device's sign-in: the provider's method name and the date. Either is nil
/// for a sign-in saved before the app kept it.
public struct AuthSignIn: Sendable, Equatable {
    public let method: String?
    public let since: Date?
}

public actor AuthSession {
    private struct Access {
        let value: String
        let expiry: Date
        let me: CloudMeResponse
    }

    private let wire: NativeAuthWire
    private let keys: DeviceKeyStore?
    private struct DeviceSession: RelayPrivate {
        let account: ChatCacheKey.Account
        let sub: String
        let sid: String
        let rotation: SHA256.Digest
        var binding: Data?

        init(_ bound: BoundRefresh) {
            account = bound.account
            sub = bound.sub
            sid = bound.sid
            rotation = SHA256.hash(data: Data(bound.refresh.utf8))
            binding = bound.deviceBinding
        }

        func matches(_ bound: BoundRefresh) -> Bool {
            account == bound.account && sub == bound.sub && sid == bound.sid && binding == bound.deviceBinding &&
                rotation == SHA256.hash(data: Data(bound.refresh.utf8))
        }
    }

    private var deviceSession: DeviceSession?
    private var authorityChecks = 0
    private var localRemovalOnly = false
    private let vault: any AuthVault
    private let cache: any ChatCache
    private let now: @Sendable () -> Date
    private let signedOut: @Sendable () async -> Void
    private let events: (@Sendable (URLRequest, EventObserver) async throws -> SecurityEventEnd)?
    private var attempt: AuthorizationAttempt?
    private var current: Access?
    private var generation = UUID()
    private var needsRefresh = false
    private var flight: Task<Access, Error>?
    private var wake: Task<Void, Never>?
    private var transitioning = false
    private var signingOut = false
    /// The wait before a refresh's next try.
    private var backoff: Task<Void, Error>?
    /// The sign-in as last refreshed while the Keychain couldn't keep it. The refresh token it replaced is spent.
    private var unsaved: BoundRefresh?
    /// The tries at owed sign-outs on their way: one at each person's (`sub`) sign-outs of every session, one at the
    /// others. They never share one, so waiting for one person's never waits on another's or on the others.
    private var everywhereSends: [String: Task<Bool, Never>] = [:]
    private var othersSend: Task<Void, Never>?
    private var terminal: AuthFailure?
    private var cursor: Int64?
    private var unboundAccess: String?
    /// Who this iPhone's saved sign-in belongs to, from the saved copy, while it can't be checked with the server.
    /// Reads refresh it first, and the first refresh that reaches the server checks it.
    private var saved: CloudMeResponse?
    private let savedIdentity: @Sendable (ChatCacheKey.Account) async -> CloudMeResponse?
    /// Told when a refresh checks the saved sign-in, whichever asked for it: a read can check it before the app's own
    /// check comes round again.
    private var checked: (@Sendable () -> Void)?
    /// The session (`sid`) of the sign-in the server last turned down in this run, beside the mark in the vault: should
    /// the Keychain not keep that mark, a Try again in this run still opens nothing from the saved copy.
    private var refusedSession: String?
    /// A sign-in whose account waits for its deletion: the server lets it do nothing but restore the account. Kept in
    /// memory only, so a relaunch asks you to sign in again.
    private var condemned: Condemned?
    private struct Condemned {
        var reply: TokenReply
        let hints: TokenReply.Hints
        let method: String?, since: Date?
        let deletion: String
        var unbound: UnboundRefresh {
            UnboundRefresh(sub: hints.sub, sid: hints.sid, refresh: reply.refresh_token, method: method, since: since)
        }
    }

    public init(config: NativeAuthConfig, accessGroup: String, cache: any ChatCache,
                savedIdentity: @escaping @Sendable (ChatCacheKey.Account) async -> CloudMeResponse? = { _ in nil },
                signedOut: @escaping @Sendable () async -> Void) {
        let network = NativeAuthNetwork()
        self.init(config: config, vault: KeychainAuthVault(group: accessGroup), cache: cache,
                  send: network.send, events: network.events, now: Date.init, sleep: { seconds in
                      try await Task.sleep(for: .seconds(seconds))
                  }, savedIdentity: savedIdentity, signedOut: signedOut)
    }

    init(config: NativeAuthConfig, vault: any AuthVault, cache: any ChatCache, send: @escaping @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse),
         events: (@Sendable (URLRequest, EventObserver) async throws -> SecurityEventEnd)? = nil,
         now: @escaping @Sendable () -> Date, sleep: @escaping @Sendable (TimeInterval) async throws -> Void,
         keys: DeviceKeyStore? = nil, savedIdentity: @escaping @Sendable (ChatCacheKey.Account) async -> CloudMeResponse? = { _ in nil },
         signedOut: @escaping @Sendable () async -> Void = {}) {
        wire = NativeAuthWire(config: config, send: send, sleep: sleep)
        self.keys = keys
        self.vault = vault
        self.cache = cache
        self.now = now
        self.savedIdentity = savedIdentity
        self.signedOut = signedOut
        self.events = events
    }

    // Only a computer request holding this run's checked access can enroll a saved sign-in.
    func deviceSigner(for issued: AuthAccess) throws -> DeviceSigner {
        guard issued.generation == generation, issued.bearer == current?.value else { throw DeviceKeyError.unavailable }
        let started = issued.generation
        try enrollDevice(started)
        let (keys, bound, _) = try deviceScope(started)
        let publicKey = try keys.publicKey(for: bound)
        return DeviceSigner(publicKey: publicKey, current: { [weak self] in
            guard let self else { return false }
            return await self.deviceCurrent(started)
        }) { [weak self] message in
            guard let self else { throw DeviceKeyError.unavailable }
            return try await self.sign(message, generation: started)
        }
    }

    private func enrollDevice(_ started: UUID) throws {
        guard deviceSession?.binding == nil else { return }
        let (keys, bound, _) = try deviceScope(started)
        let pin = try keys.create(for: bound)
        // A crash here leaves an unmarked key. The next attempt replaces it.
        var (_, _, record) = try deviceScope(started)
        record.active?.deviceBinding = pin
        do { try vault.write(record) }
        catch { throw DeviceKeyError.unavailable }
        deviceSession?.binding = pin
    }

    private func finishSignIn() {
        transitioning = false
        if keys != nil, current != nil { try? enrollDevice(generation) }
    }

    private func deviceCurrent(_ started: UUID) -> Bool {
        guard let (keys, bound, _) = try? deviceScope(started) else { return false }
        return (try? keys.publicKey(for: bound)) != nil
    }

    private func sign(_ message: Data, generation started: UUID) throws -> Data {
        let (keys, bound, _) = try deviceScope(started)
        return try keys.sign(message, for: bound)
    }

    private func deviceScope(_ started: UUID) throws -> (DeviceKeyStore, BoundRefresh, AuthRecord) {
        guard let keys, let deviceSession, let current, generation == started, !transitioning,
              !signingOut, !localRemovalOnly, !needsRefresh, flight == nil, authorityChecks == 0,
              unsaved == nil, terminal == nil, current.expiry.timeIntervalSince(now()) > 60, !Task.isCancelled,
              let record = try? vault.read(), record.cleanup.isEmpty, record.unbound == nil,
              let bound = record.active, deviceSession.matches(bound),
              bound.account.environment == wire.config.environment, bound.account.accountID == current.me.user.id,
              bound.refused != true, refusedSession != bound.sid,
              record.pending.isEmpty || (othersSend == nil && everywhereSends.isEmpty),
              !record.pending.contains(where: { $0.bound.sid == bound.sid || $0.everywhere(of: bound.sub) }),
              (try? keys.removalPending()) == false else { throw DeviceKeyError.unavailable }
        return (keys, bound, record)
    }

    public func begin(fresh: Bool = false) async throws -> URL {
        // A sign-out of every session the server hasn't heard yet would end this sign-in too once it lands: it gets
        // its try first, before the provider makes the new session. Which ones are owed comes from the record the
        // sign-in was let in on, so a read that fails after it never counts as nothing owed.
        let owing = owingSignOutEverywhere(in: try checkCanBegin())
        if !owing.isEmpty {
            try await sendOwedSignOutsEverywhereNow(of: owing)
            try checkCanBegin()
        }
        let next = AuthorizationAttempt(config: wire.config, now: now())
        attempt = next
        return next.start(wire.config, fresh: fresh)
    }

    /// The saved record a sign-in can begin on.
    @discardableResult
    private func checkCanBegin() throws -> AuthRecord? {
        let record = try vault.read()
        guard !transitioning, current == nil, record?.active == nil, record?.unbound == nil, record?.cleanup.isEmpty != false else { throw AuthFailure.busy }
        if let keys, try keys.removalPending() {
            try retryDeviceRemoval(record)
        }
        return record
    }

    public func cancel() { attempt = nil }

    /// How and when this device signed in, while it is signed in.
    public func signIn() -> AuthSignIn? {
        guard current != nil || saved != nil, let bound = try? vault.read()?.active else { return nil }
        return AuthSignIn(method: bound.method, since: bound.since)
    }

    public func complete(_ callback: URL) async throws -> CloudMeResponse {
        guard let attempt else { throw AuthFailure.callback }
        self.attempt = nil
        let code = try attempt.code(from: callback, scheme: wire.config.scheme, now: now())
        transitioning = true
        defer { finishSignIn() }
        let reply = try await wire.grant(["grant_type": "authorization_code", "code": code,
                                          "code_verifier": attempt.verifier], refreshing: false)
        return try await bind(reply, method: reply.authentication_method, since: now())
    }

    /// `method` and `since` describe the sign-in itself, so a rebind after an app update keeps the first ones.
    private func bind(_ reply: TokenReply, method: String?, since: Date?) async throws -> CloudMeResponse {
        do {
            let hints = try reply.hints(config: wire.config)
            let me = try await wire.me(reply, expected: nil)
            let owner = ChatCacheKey.Account(environment: wire.config.environment, accountID: me.user.id)
            try await cache.activate(owner)
            let bound = BoundRefresh(account: owner, sub: hints.sub, sid: hints.sid, refresh: reply.refresh_token,
                                     method: method, since: since)
            try saveActive(bound)
            if keys != nil { deviceSession = DeviceSession(bound) }
            publish(reply, hints, me)
            wait(as: nil, sid: hints.sid)
            return me
        } catch let failure as AuthFailure where failure.isUpgrade {
            let hints = try reply.hints(config: wire.config)
            var record = try vault.read() ?? AuthRecord()
            // No Zeros account is bound until /me succeeds. Keep rotation material only for rebinding or explicit revoke.
            record.unbound = UnboundRefresh(sub: hints.sub, sid: hints.sid, refresh: reply.refresh_token,
                                            method: method, since: since)
            try vault.write(record)
            unboundAccess = reply.access_token
            throw stopForUpgrade(failure)
        } catch AuthFailure.clientDisabled {
            throw AuthFailure.clientDisabled
        } catch {
            if (error as? AuthHTTPError)?.code == "account_deleted", let hints = try? reply.hints(config: wire.config),
               let deletion = try? await wire.scheduledDeletion(reply) {
                wait(as: Condemned(reply: reply, hints: hints, method: method, since: since, deletion: deletion.id), sid: hints.sid)
                throw AuthFailure.deletionScheduled(deletion.account)
            }
            try? await wire.revoke(reply.access_token, scope: .current)
            throw AuthFailure.binding
        }
    }

    /// Keeps the account that waits for its deletion, and signs in to it.
    public func restoreAccount() async throws -> CloudMeResponse {
        guard var waiting = condemned, !transitioning else { throw AuthFailure.signedOut }
        transitioning = true
        defer { finishSignIn() }
        // The screen may have stood there for longer than an access token lasts.
        if Date(timeIntervalSince1970: try waiting.reply.hints(config: wire.config).exp).timeIntervalSince(now()) <= 60 {
            waiting.reply = try await rotateUnbound(waiting.unbound)
            condemned = waiting
        }
        do { try await wire.restoreAccount(waiting.reply.access_token, deletion: waiting.deletion) }
        catch let error as AuthHTTPError where error.code == "deletion_not_pending" {
            // Already restored: by a try whose answer was lost, or on the Mac.
        }
        condemned = nil
        return try await bind(waiting.reply, method: waiting.method, since: waiting.since)
    }

    /// A new sign-in, `sid`, takes the place of the one that waited to restore its account.
    private func wait(as next: Condemned?, sid: String) {
        if let earlier = condemned, earlier.hints.sid != sid { signOutLater(earlier) }
        condemned = next
    }

    /// Leaves the account that waits for its deletion as it is.
    public func leaveAccount() {
        guard let waiting = condemned else { return }
        condemned = nil
        signOutLater(waiting)
    }

    /// Owed until the server hears it, as any sign-out.
    private func signOutLater(_ waiting: Condemned) {
        try? changeVault { $0.pending.append(owed(waiting.unbound, scope: .current)) }
        Task {
            // One already on its way read what was owed before this.
            await othersSend?.value
            sendOwedSignOutsLater()
        }
    }

    public func restore() async throws -> CloudMeResponse? {
        if let terminal { throw terminal }
        guard !transitioning else { throw AuthFailure.busy }
        if let current { return current.me }
        var recordAtLaunch = try vault.read()
        if keys != nil { recordAtLaunch = try retryDeviceRemoval(recordAtLaunch) }
        guard let saved = recordAtLaunch else { return nil }
        // A sign-out the server didn't hear is sent at each launch until the server answers, so "other devices sign
        // out when you're online" holds. It goes once the launch is done, so a server slow to answer never holds the
        // app at its opening screen, and it never restores a login.
        defer { sendOwedSignOutsLater() }
        transitioning = true
        defer { transitioning = false }
        for owner in saved.cleanup {
            try await cache.purge(owner)
        }
        try changeVault { record in
            record.cleanup.subtract(saved.cleanup)
            // One for a sign-in no account was bound to waits with the others, so it never holds up a new sign-in.
            if let unbound = record.unbound, let scope = unbound.revoke {
                record.unbound = nil
                record.pending.append(owed(unbound, scope: scope))
            }
        }
        guard var record = try vault.read() else { return nil }
        // Except one of every session of the person signed in here: landing later, it would end this sign-in too. It
        // goes first, as it would have when you signed out, and only it: the others still go after the launch.
        if let person = record.active?.sub ?? record.unbound?.sub, owingSignOutEverywhere(in: record).contains(person) {
            try await sendOwedSignOutsEverywhereNow(of: [person])
            guard let next = try vault.read() else { return nil }
            record = next
        }
        if let unbound = record.unbound {
            let reply: TokenReply
            do { reply = try await rotateUnbound(unbound) }
            catch let error as AuthFailure where error == .invalidGrant || error == .binding {
                try changeVault { $0.unbound = nil }
                if error == .binding { throw error }
                return nil
            }
            let rotated = UnboundRefresh(sub: unbound.sub, sid: unbound.sid, refresh: reply.refresh_token,
                                         method: unbound.method, since: unbound.since)
            try changeVault { $0.unbound = rotated }
            do { return try await bind(reply, method: unbound.method, since: unbound.since) }
            catch let error as AuthFailure where !error.isUpgrade {
                try changeVault { $0.unbound = nil }
                throw error
            }
        }
        guard record.active != nil else { return nil }
        do { return try await refresh().me }
        catch let failure as AuthFailure where failure.isUpgrade { throw stopForUpgrade(failure) }
    }

    /// Before the sign-in opened on the saved copy is checked, a read's check as well as `verify`'s: the owed sign-out
    /// of every session of the person signed in here goes first, as at launch, since landing after the check it would
    /// end this sign-in too. Whatever checks it meanwhile shares that try, and a read that fails fails the check rather
    /// than count as nothing owed.
    private func sendOwedSignOutsBeforeCheck() async throws {
        let record = try vault.read()
        guard let person = record?.active?.sub, owingSignOutEverywhere(in: record).contains(person) else { return }
        let send = everywhereSends[person] ?? sendOwedSignOutsEverywhere(of: person)
        guard await send.value else { throw AuthFailure.storage }
    }

    /// Finishes once the sign-outs a launch is sending have each had their try.
    func owedSignOutsSent() async {
        while let running = everywhereSends.values.first { _ = await running.value }
        await othersSend?.value
    }

    /// One more try at the owed sign-outs of every session of these people, after the try at them already on its
    /// way. The try at another person's, or at the other owed sign-outs, never holds it up. Throws when the saved
    /// record couldn't be read for it, rather than go on as if nothing were owed.
    private func sendOwedSignOutsEverywhereNow(of people: [String]) async throws {
        var sends: [Task<Bool, Never>] = []
        for each in people {
            while let running = everywhereSends[each] { _ = await running.value }
            sends.append(sendOwedSignOutsEverywhere(of: each))
        }
        var read = true
        for send in sends {
            if await !send.value { read = false }
        }
        if !read { throw AuthFailure.storage }
    }

    /// Starts the tries at the owed sign-outs not already on their way. One of every session of the person signed in
    /// here is never among them: landing once that sign-in is restored or checked, it would end it too, so it only
    /// goes first. In the background, a read that fails leaves them all owed for the next launch.
    private func sendOwedSignOutsLater() {
        let record = try? vault.read()
        let signedIn = record?.active?.sub ?? record?.unbound?.sub
        for each in owingSignOutEverywhere(in: record) where each != signedIn && everywhereSends[each] == nil {
            sendOwedSignOutsEverywhere(of: each)
        }
        if othersSend == nil {
            othersSend = Task {
                await sendOwedSignOuts { !$0.everywhere() }
                othersSend = nil
            }
        }
    }

    /// A try at this person's owed sign-outs of every session, kept as theirs until it is done. False when the saved
    /// record couldn't be read for it.
    @discardableResult
    private func sendOwedSignOutsEverywhere(of person: String) -> Task<Bool, Never> {
        let send = Task {
            let read = await sendOwedSignOuts { $0.everywhere(of: person) }
            everywhereSends[person] = nil
            return read
        }
        everywhereSends[person] = send
        return send
    }

    /// Each person (`sub`) with an owed sign-out of every session in this record, once.
    private func owingSignOutEverywhere(in record: AuthRecord?) -> [String] {
        var people: [String] = []
        for item in record?.pending ?? [] where item.everywhere() && !people.contains(item.bound.sub) {
            people.append(item.bound.sub)
        }
        return people
    }

    /// One try at each sign-out the server didn't hear that `which` picks; the ones still unheard wait for the next
    /// launch. Each change is written on a fresh read of the vault, so a sign-in, a refresh or a sign-out made meanwhile
    /// stays. False when the vault couldn't be read, so none had its try.
    @discardableResult
    private func sendOwedSignOuts(_ which: (PendingRevoke) -> Bool) async -> Bool {
        let record: AuthRecord?
        do { record = try vault.read() } catch { return false }
        for item in record?.pending.filter(which) ?? [] {
            var refresh = item.bound.refresh
            let settled = await retryRevoke(item.bound, scope: item.scope) { rotated in
                try self.changeOwed(sid: item.bound.sid, refresh: refresh, to: rotated)
                refresh = rotated
            }
            if settled { try? changeOwed(sid: item.bound.sid, refresh: refresh, to: nil) }
        }
        return true
    }

    /// One try at a sign-out the server didn't hear. True once it is settled: the server answered either way, or the
    /// session is already gone.
    private func retryRevoke(_ bound: BoundRefresh, scope: AuthScope, keep: (String) throws -> Void) async -> Bool {
        let reply: TokenReply
        do {
            reply = try await rotate(bound, retry: false)
        } catch let failure as AuthFailure where failure == .invalidGrant || failure == .binding || failure == .refused {
            // A refused refresh is an answer too, as it is at sign-out: asking again at the next launch hears it again.
            return true
        } catch let error as AuthHTTPError where !error.isTransient {
            return true
        } catch {
            return false
        }
        guard let hints = try? reply.hints(config: wire.config), hints.sub == bound.sub, hints.sid == bound.sid else {
            return true
        }
        // Rotation is irreversible upstream: the new token is kept before more awaits, so a launch cut short while the
        // sign-out is sent still holds the token the provider issued. Should it not keep, the sign-out is sent anyway.
        try? keep(reply.refresh_token)
        return await revoke(reply.access_token, scope: scope) != .transient
    }

    /// The owed sign-out of session `sid` that still holds `refresh`, on a fresh read of the vault: given the refresh
    /// token it was rotated to, or dropped once settled.
    private func changeOwed(sid: String, refresh: String, to next: String?) throws {
        try changeVault { record in
            guard let index = record.pending.firstIndex(where: { $0.bound.sid == sid && $0.bound.refresh == refresh })
            else { return }
            if let next {
                var bound = record.pending[index].bound
                bound.refresh = next
                record.pending[index] = PendingRevoke(bound: bound, scope: record.pending[index].scope)
            } else {
                record.pending.remove(at: index)
            }
        }
    }

    /// A sign-out of a sign-in no Zeros account was bound to, kept with the owed ones. It names no account: nothing of
    /// it was saved on this iPhone.
    private func owed(_ unbound: UnboundRefresh, scope: AuthScope) -> PendingRevoke {
        PendingRevoke(bound: BoundRefresh(account: .init(environment: wire.config.environment, accountID: ""),
                                          sub: unbound.sub, sid: unbound.sid, refresh: unbound.refresh,
                                          method: unbound.method, since: unbound.since),
                      scope: scope)
    }

    /// Changes the saved record on a fresh read, with no wait in between, so what another step saved meanwhile stays.
    private func changeVault(_ change: (inout AuthRecord) -> Void) throws {
        var record = try vault.read() ?? AuthRecord()
        change(&record)
        try vault.write(record.empty ? nil : record)
    }

    /// After `restore` couldn't reach the server: this iPhone's saved sign-in, named by the saved copy of who it belongs
    /// to, so the app can open on what it saved. Nothing here is checked: the next read refreshes the sign-in first, and
    /// an answer turning it down then ends it as it would have ended the launch.
    public func restoreSaved() async -> CloudMeResponse? {
        guard terminal == nil, !transitioning, current == nil, flight == nil,
              keys == nil || (try? keys?.removalPending()) == false,
              // A sign-out still owed is for a session already gone from this iPhone. It is sent once this sign-in is
              // checked, so it doesn't keep this one from its saved copy.
              let record = try? vault.read(), let bound = record.active, record.unbound == nil, record.cleanup.isEmpty,
              // One the server turned down stays closed, at this launch and any later one, until a check lets it in.
              bound.refused != true, refusedSession != bound.sid,
              let me = await savedIdentity(bound.account), me.user.id == bound.account.accountID,
              // Nothing changed the sign-in while the saved copy was read.
              terminal == nil, !transitioning, current == nil,
              keys == nil || (try? keys?.removalPending()) == false,
              (try? vault.read())?.active?.account == bound.account else { return nil }
        saved = me
        return me
    }

    /// Who the saved sign-in belongs to, from the saved copy, once the server refuses this version: the app shows what it
    /// saved behind the update it asks for, and can check nothing.
    public func outdatedOwner() async -> CloudMeResponse? {
        guard terminal?.isUpgrade == true, let bound = try? vault.read()?.active, bound.refused != true,
              let me = await savedIdentity(bound.account), me.user.id == bound.account.accountID else { return nil }
        return me
    }

    /// `action` runs once a refresh checks the saved sign-in, a read's as well as `verify`'s.
    public func whenChecked(_ action: @escaping @Sendable () -> Void) { checked = action }

    /// Checks a sign-in restored from the saved copy with the server, sharing a refresh a read already started.
    /// Answers who it belongs to now.
    public func verify() async throws -> CloudMeResponse {
        if let terminal { throw terminal }
        let me: CloudMeResponse
        if let current {
            me = current.me
        } else {
            guard saved != nil else { throw AuthFailure.signedOut }
            _ = try await savedAccess()
            guard let current else { throw AuthFailure.signedOut }
            me = current.me
        }
        // The launch that opened on the saved copy couldn't send the sign-outs still owed. Now the server answers.
        sendOwedSignOutsLater()
        return me
    }

    /// One try, without the backoff a checked sign-in's refresh waits out: offline, a read falls back to the saved
    /// copy at once, and the app checks again later on its own schedule.
    private func savedAccess() async throws -> AuthAccess {
        let started = generation
        try await sendOwedSignOutsBeforeCheck()
        // A sign-out that began meanwhile spends the same single-use refresh token.
        guard started == generation, !transitioning else { throw AuthFailure.signedOut }
        do { return try await refreshedAccess(retry: false) }
        catch let failure as AuthFailure where failure.isUpgrade { throw stopForUpgrade(failure) }
        catch AuthFailure.refused {
            // The server turned the saved sign-in down: reads stop asking it, and the app hears at once.
            endSaved()
            throw AuthFailure.refused
        }
    }

    private func saveActive(_ bound: BoundRefresh, replacing previous: BoundRefresh? = nil) throws {
        unsaved = bound
        var record = try vault.read() ?? AuthRecord()
        if let previous {
            guard let active = record.active, DeviceSession(previous).matches(active),
                  previous.refused == active.refused, record.unbound == nil, record.cleanup.isEmpty else {
                unsaved = nil
                throw AuthFailure.signedOut
            }
        }
        record.active = bound
        record.unbound = nil
        do { try vault.write(record) }
        catch {
            // An interrupted write may already have committed. Keep signing blocked until renewal succeeds.
            if let previous, deviceSession?.matches(previous) == true,
               let saved = try? vault.read()?.active, DeviceSession(bound).matches(saved) {
                deviceSession = DeviceSession(bound)
            }
            throw error
        }
        unsaved = nil
    }

    /// The sign-in to refresh or sign out: the saved one, as last refreshed.
    private func active() throws -> BoundRefresh? {
        try vault.read()?.active.map(latest)
    }

    private func latest(_ bound: BoundRefresh) -> BoundRefresh {
        guard let unsaved, unsaved.account == bound.account, unsaved.sid == bound.sid else { return bound }
        return unsaved
    }

    private func rotateUnbound(_ value: UnboundRefresh) async throws -> TokenReply {
        let reply = try await wire.grant(["grant_type": "refresh_token", "refresh_token": value.refresh], refreshing: false)
        let hints = try reply.hints(config: wire.config)
        guard hints.sub == value.sub, hints.sid == value.sid else { throw AuthFailure.binding }
        return reply
    }

    private func stopForUpgrade(_ failure: AuthFailure) -> AuthFailure {
        terminal = failure
        wake?.cancel()
        wake = nil
        return failure
    }

    private func rotate(_ stored: BoundRefresh, retry: Bool = true) async throws -> TokenReply {
        let started = generation
        return try await wire.grant(["grant_type": "refresh_token", "refresh_token": stored.refresh], refreshing: retry,
                                    pause: { try await self.pause($0) }) {
            try await self.checkRotation(started)
        }
    }

    /// The provider can ask for many minutes. A sign-out ends the wait, and refreshes the sign-in itself.
    private func pause(_ seconds: TimeInterval) async throws {
        guard !signingOut else { throw AuthFailure.signedOut }
        let wait = Task { try await wire.sleep(seconds) }
        backoff = wait
        defer { backoff = nil }
        do { try await wait.value } catch { throw signingOut ? AuthFailure.signedOut : error }
    }

    private func checkRotation(_ started: UUID) throws {
        if let terminal { throw terminal }
        guard started == generation else { throw AuthFailure.signedOut }
    }

    /// Who the sign-in belongs to couldn't be read. Out of reach, or answered only for now, it stays unknown; any other
    /// answer is about the sign-in, not about what a read asked for, and reaches the read as one.
    private nonisolated static func signInFailure(_ error: any Error) -> any Error {
        switch error {
        case is AuthFailure, is CancellationError: error
        case let error as AuthHTTPError: error.isTransient ? AuthFailure.unavailable : AuthFailure.refused
        case is URLError: AuthFailure.unavailable
        default: AuthFailure.refused
        }
    }

    /// The saved sign-in was checked, either way: nothing opens on the saved copy any more, and the app hears of it.
    private func endSaved() {
        guard saved != nil else { return }
        saved = nil
        checked?()
        checked = nil
    }

    private func publish(_ reply: TokenReply, _ hints: TokenReply.Hints, _ me: CloudMeResponse) {
        let expiry = Date(timeIntervalSince1970: hints.exp)
        localRemovalOnly = false
        current = Access(value: reply.access_token, expiry: expiry, me: me)
        endSaved()
        checked = nil
        needsRefresh = false
        wake?.cancel()
        let delay = expiry.timeIntervalSince(now()) - 60
        // A short-lived/malformed expiry hint must not spin a refresh loop. Access also checks on demand.
        if terminal == nil, (0...31_622_400).contains(delay), delay > 0 {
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
        if let terminal { throw terminal }
        guard !transitioning else { throw AuthFailure.signedOut }
        guard let current else {
            // A sign-in restored from the saved copy has no access yet: its first refresh checks it.
            guard saved != nil else { throw AuthFailure.signedOut }
            return try await savedAccess()
        }
        if needsRefresh || flight != nil || current.expiry.timeIntervalSince(now()) <= 60 {
            return try await refreshedAccess()
        }
        return AuthAccess(generation: generation, bearer: current.value)
    }

    public func afterUnauthorized(_ rejected: AuthAccess) async throws -> AuthAccess {
        if let terminal { throw terminal }
        guard !transitioning, rejected.generation == generation, let current else { throw AuthFailure.signedOut }
        if current.value != rejected.bearer { return try await access() }
        return try await refreshedAccess()
    }

    private func refreshedAccess(retry: Bool = true) async throws -> AuthAccess {
        let started = generation
        let fresh = try await refresh(retry: retry)
        if let terminal { throw terminal }
        guard started == generation, !transitioning, current?.value == fresh.value else { throw AuthFailure.signedOut }
        return AuthAccess(generation: started, bearer: fresh.value)
    }

    private func refresh(retry: Bool = true) async throws -> Access {
        if let flight { return try await flight.value }
        guard let durable = try vault.read()?.active else { throw AuthFailure.signedOut }
        let bound = latest(durable)
        if let deviceSession, !deviceSession.matches(durable) { throw AuthFailure.signedOut }
        let started = generation
        needsRefresh = true
        func retire(_ value: BoundRefresh, replacing previous: BoundRefresh? = nil) async throws {
            if keys != nil {
                guard let active = try vault.read()?.active, DeviceSession(previous ?? value).matches(active) else {
                    throw AuthFailure.signedOut
                }
            }
            try await forget(value, pending: nil)
        }
        func check() async throws -> Access {
            try checkRotation(started)
            let reply: TokenReply
            do { reply = try await rotate(bound, retry: retry) }
            catch AuthFailure.invalidGrant {
                try checkRotation(started)
                try await retire(bound, replacing: durable)
                throw AuthFailure.invalidGrant
            }
            guard started == generation else { throw AuthFailure.signedOut }
            let hints: TokenReply.Hints
            do {
                hints = try reply.hints(config: wire.config)
                guard hints.sub == bound.sub, hints.sid == bound.sid else { throw AuthFailure.binding }
            } catch {
                try checkRotation(started)
                try? await wire.revoke(reply.access_token, scope: .current)
                try await retire(bound, replacing: durable)
                throw AuthFailure.binding
            }
            var next = bound
            next.refresh = reply.refresh_token
            // Rotation is irreversible upstream. Commit before any more awaits or in-memory publication.
            try saveActive(next, replacing: keys == nil ? nil : durable)
            try checkRotation(started)
            let me: CloudMeResponse
            if let current { me = current.me }
            else {
                do {
                    me = try await wire.me(reply, expected: bound.account.accountID)
                } catch AuthFailure.clientDisabled {
                    try await retire(next)
                    throw AuthFailure.clientDisabled
                } catch let refusal as AuthHTTPError where refusal.status == 401 {
                    // The server answered who the sign-in is with a refusal. Only a revocation it confirms ends the
                    // sign-in here; either way it is an answer, not being offline.
                    let revoked: Bool
                    do { revoked = try await wire.snapshotConfirmsRevocation(fresh: reply.access_token) }
                    catch AuthFailure.unavailable { revoked = false }
                    catch { throw Self.signInFailure(error) }
                    if revoked {
                        try await retire(next)
                        throw AuthFailure.signedOut
                    }
                    throw AuthFailure.refused
                } catch AuthFailure.binding {
                    try? await wire.revoke(reply.access_token, scope: .current)
                    try await retire(next)
                    throw AuthFailure.binding
                } catch {
                    throw Self.signInFailure(error)
                }
                try await cache.activate(bound.account)
            }
            // Checked, the sign-in opens on the saved copy again when the server can't be reached.
            if refusedSession == bound.sid { refusedSession = nil }
            if bound.refused != nil { try? changeRefused(of: bound, to: nil) }
            if keys != nil {
                if current == nil {
                    guard let saved = try vault.read()?.active, DeviceSession(next).matches(saved) else { throw AuthFailure.signedOut }
                }
                deviceSession = current == nil || deviceSession?.matches(durable) == true ? DeviceSession(next) : nil
            }
            publish(reply, hints, me)
            return Access(value: reply.access_token, expiry: Date(timeIntervalSince1970: hints.exp), me: me)
        }
        let task = Task { () throws -> Access in
            defer { flight = nil }
            do { return try await check() }
            catch AuthFailure.refused {
                // Kept for Try again, the sign-in the server turned down opens nothing from the saved copy, after a
                // relaunch without a connection too, until a check lets it in. It is kept before the refresh ends,
                // so nothing reads the saved sign-in in between.
                refusedSession = bound.sid
                try? changeRefused(of: bound, to: true)
                throw AuthFailure.refused
            }
        }
        flight = task
        return try await task.value
    }

    /// Marks the saved sign-in as turned down by the server, or not, on a fresh read, while it is still this one.
    private func changeRefused(of bound: BoundRefresh, to refused: Bool?) throws {
        try changeVault { record in
            if record.active?.sid == bound.sid { record.active?.refused = refused }
        }
    }

    public func socketClosed(_ code: Int, using issued: AuthAccess) async throws {
        guard code == 4001 || code == 4002 else { return }
        try await checkAuthority(using: issued)
    }

    public func monitorForeground(onFailure: @Sendable (AuthFailure) async -> Void = { _ in },
                                  onGap: @escaping @Sendable () async -> Void = {},
                                  onHint: @escaping @Sendable (WorkspaceHint) async -> Void = { _ in },
                                  onOffer: @escaping @Sendable (URL?) async -> Void = { _ in },
                                  canConnect: @Sendable () async -> Bool = { true }) async {
        guard let events, current != nil else { return }
        let started = generation
        var delay: TimeInterval = 3
        while !Task.isCancelled, !transitioning, started == generation, terminal == nil {
            guard await canConnect(), !Task.isCancelled else { return }
            do {
                let issued = try await access()
                guard issued.generation == started else { return }
                var request = wire.config.prepare(URLRequest(url: wire.config.api.appending(path: "v1/auth/events")), bearer: issued.bearer)
                request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                if let cursor { request.setValue(String(cursor), forHTTPHeaderField: "Last-Event-ID") }
                let consumed: @Sendable (Int64, Bool, WorkspaceHint?) async -> Void = { [weak self] cursor, gap, hint in
                    guard let self, await self.consume(cursor, generation: started) else { return }
                    if gap { await onGap() }
                    if let hint { await onHint(hint) }
                }
                #if DEBUG
                let observer = EventObserver(consumed: consumed, offered: onOffer, diagnostics: wire.diagnostics)
                #else
                let observer = EventObserver(consumed: consumed, offered: onOffer)
                #endif
                let end = try await events(request, observer)
                try Task.checkCancellation()
                guard started == generation, terminal == nil else { return }
                if let next = end.cursor { cursor = next }
                if end.authorityHint { try await checkAuthority(using: issued) }
                if end.ready { delay = 3 }
            } catch let failure as AuthFailure where failure.isUpgrade || failure == .clientDisabled {
                guard started == generation else { return }
                if failure.isUpgrade { _ = stopForUpgrade(failure) }
                else if let bound = try? vault.read()?.active { try? await forget(bound, pending: nil) }
                await onFailure(failure)
                return
            } catch {}
            guard !Task.isCancelled, started == generation, terminal == nil else { return }
            do { try await wire.sleep(delay) } catch { return }
            delay = min(delay * 2, 60)
        }
    }

    private func consume(_ next: Int64, generation started: UUID) -> Bool {
        guard !Task.isCancelled, generation == started, !transitioning, terminal == nil else { return false }
        cursor = next
        return true
    }

    private func checkAuthority(using issued: AuthAccess) async throws {
        if let terminal { throw terminal }
        guard !transitioning, issued.generation == generation, current != nil else { throw AuthFailure.signedOut }
        if keys != nil { authorityChecks += 1 }
        defer { if keys != nil { authorityChecks -= 1 } }
        let fresh = try await refreshedAccess()
        let revoked: Bool
        do { revoked = try await wire.snapshotConfirmsRevocation(fresh: fresh.bearer) }
        catch let failure as AuthFailure where failure.isUpgrade { throw stopForUpgrade(failure) }
        guard terminal == nil, revoked,
              !transitioning, flight == nil, current?.value == fresh.bearer, generation == fresh.generation else { return }
        deviceSession = nil
        guard let bound = try vault.read()?.active else { return }
        try await forget(bound, pending: nil)
        throw AuthFailure.signedOut
    }

    public func revokeOthers() async throws {
        if keys != nil { authorityChecks += 1 }
        defer { if keys != nil { authorityChecks -= 1 } }
        let first = try await access()
        do {
            do { _ = try await wire.request(.revokeOthers, bearer: first.bearer, body: [:]) }
            catch let error as AuthHTTPError where error.status == 401 {
                if generation == first.generation, error.code == "session_revoked" || error.code == "account_deleted" {
                    deviceSession = nil
                }
                let fresh = try await afterUnauthorized(first)
                _ = try await wire.request(.revokeOthers, bearer: fresh.bearer, body: [:])
            }
        } catch let failure as AuthFailure where failure.isUpgrade { throw stopForUpgrade(failure) }
        catch AuthFailure.clientDisabled {
            deviceSession = nil
            if let bound = try vault.read()?.active { try await forget(bound, pending: nil) }
            throw AuthFailure.clientDisabled
        } catch let error as AuthHTTPError {
            if generation == first.generation, error.code == "session_revoked" || error.code == "account_deleted" {
                deviceSession = nil
            }
            throw error
        }
    }

    #if DEBUG
    public nonisolated var diagnostics: RequestDiagnostics { wire.diagnostics }
    #endif

    public func cloudRead(_ source: URLRequest, owner: ChatCacheKey.Account, route: CloudReadRoute,
                          beforeSend: @Sendable () throws -> Void = {}) async throws -> Data {
        if let terminal { throw terminal }
        guard let url = source.url, url.scheme == "https", url.host == wire.config.api.host,
              url.port == nil, url.user == nil, url.password == nil, url.path.hasPrefix("/v1/"),
              owner.environment == wire.config.environment, owner.accountID == (current?.me ?? saved)?.user.id
        else { throw AuthFailure.binding }
        var issued = try await access()
        for attempt in 0...1 {
            try Task.checkCancellation()
            if let terminal { throw terminal }
            guard !transitioning, issued.generation == generation else { throw AuthFailure.signedOut }
            try beforeSend()
            let (data, response) = try await wire.read(wire.config.prepare(source, bearer: issued.bearer), route: route)
            guard !transitioning, issued.generation == generation else { throw AuthFailure.signedOut }
            if let terminal { throw terminal }
            if (200..<300).contains(response.statusCode) { return data }
            let error = AuthHTTPError(response, data: data)
            if let upgrade = error.upgrade { throw stopForUpgrade(upgrade) }
            if error.clientDisabled {
                if let bound = try vault.read()?.active { try await forget(bound, pending: nil) }
                throw AuthFailure.clientDisabled
            }
            if keys != nil, error.code == "session_revoked" || error.code == "account_deleted" || (error.status == 401 && attempt > 0) {
                deviceSession = nil
            }
            guard error.status == 401, attempt == 0,
                  error.code != "session_revoked", error.code != "account_deleted" else { throw error }
            issued = try await afterUnauthorized(issued)
        }
        throw AuthFailure.unavailable
    }

    /// Whether the server heard the sign-out.
    public func signOut(_ scope: AuthScope) async throws -> Bool { try await signOutOutcome(scope) == .revoked }

    /// Signs this device out and says how the server's side ended: heard, owed (sent again at each launch until the
    /// server answers) or refused. It waits for a refresh already on its way and for the server's answer, and this
    /// device is signed out even when that answer never comes.
    public func signOutOutcome(_ scope: AuthScope) async throws -> AuthSignOut {
        guard !transitioning else { throw AuthFailure.busy }
        transitioning = true
        signingOut = true
        defer {
            transitioning = false
            signingOut = false
        }
        backoff?.cancel()
        if let flight { _ = try? await flight.value }
        var stored = try vault.read()
        if keys != nil {
            stored = try retryDeviceRemoval(stored)
            if localRemovalOnly, stored?.active != nil || stored?.unbound != nil { return .refused }
        }
        if var unbound = stored?.unbound {
            var result: RevokeResult = .needsFreshBearer
            if let unboundAccess { result = await revoke(unboundAccess, scope: scope) }
            if result == .needsFreshBearer {
                do {
                    let reply = try await rotateUnbound(unbound)
                    unbound = .init(sub: unbound.sub, sid: unbound.sid, refresh: reply.refresh_token,
                                    method: unbound.method, since: unbound.since)
                    unbound.revoke = scope
                    let rotated = unbound
                    try changeVault { $0.unbound = rotated }
                    result = await revoke(reply.access_token, scope: scope)
                } catch AuthFailure.invalidGrant { result = scope == .current ? .revoked : .refused }
                catch AuthFailure.refused { result = .refused }
                catch { result = .transient }
            }
            let unheard = result == .transient ? owed(unbound, scope: scope) : nil
            // Unheard, it waits with the other owed sign-outs, so it never holds up a new sign-in.
            try changeVault { record in
                record.unbound = nil
                if let unheard { record.pending.append(unheard) }
            }
            unboundAccess = nil
            terminal = nil
            await signedOut()
            return AuthSignOut(result)
        }
        // A refresh on its way can find the session already ended. Nothing is left to send the sign-out with then, so
        // only this device's holds: one of every session wasn't heard.
        guard var bound = try active() else {
            if keys != nil, let stored, !stored.cleanup.isEmpty {
                for owner in stored.cleanup { try await cache.purge(owner) }
                try changeVault { $0.cleanup.subtract(stored.cleanup) }
            }
            return scope == .current ? .revoked : .refused
        }
        var result: RevokeResult = .needsFreshBearer
        if let current, !needsRefresh, current.expiry.timeIntervalSince(now()) > 60 {
            result = await revoke(current.value, scope: scope)
        }
        if result == .needsFreshBearer {
            let reply: TokenReply
            do { reply = try await rotate(bound, retry: false) }
            catch AuthFailure.invalidGrant {
                try await forget(bound, pending: nil)
                return scope == .current ? .revoked : .refused
            } catch AuthFailure.refused {
                // An answer, so trying again at the next launch would only hear it again.
                try await forget(bound, pending: nil)
                return .refused
            } catch {
                try await forget(bound, pending: scope)
                return .owed
            }
            guard let hints = try? reply.hints(config: wire.config),
                  hints.sub == bound.sub, hints.sid == bound.sid else {
                try? await wire.revoke(reply.access_token, scope: .current)
                try await forget(bound, pending: nil)
                return .refused
            }
            bound.refresh = reply.refresh_token
            // Do not publish a bearer during sign-out. Even a storage failure must not skip revocation and purge.
            try? saveActive(bound)
            result = await revoke(reply.access_token, scope: scope)
        }
        try await forget(bound, pending: result == .transient ? scope : nil)
        return AuthSignOut(result)
    }

    fileprivate enum RevokeResult { case revoked, needsFreshBearer, transient, refused }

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

    @discardableResult
    private func retryDeviceRemoval(_ saved: AuthRecord?) throws -> AuthRecord? {
        guard let keys else { return saved }
        let pending = try keys.removalPending()
        if pending { localRemovalOnly = true }
        var record = saved
        if pending, let bound = record?.active {
            // A failed removal can also cover a key whose enrollment was interrupted before the mark.
            record?.active = nil
            record?.cleanup.insert(bound.account)
            try vault.write(record)
        }
        guard record?.active == nil else { return record }
        do { try keys.remove() }
        catch { throw AuthFailure.storage }
        if pending { try keys.finishRemoval() }
        return record
    }

    private func forget(_ bound: BoundRefresh, pending: AuthScope?) async throws {
        let previousTransition = transitioning
        transitioning = true
        defer { transitioning = previousTransition }
        wake?.cancel()
        wake = nil
        current = nil
        deviceSession = nil
        let removed = (try? keys?.remove()) != nil || keys == nil
        if !removed {
            localRemovalOnly = true
            try? keys?.markRemoval()
        }
        saved = nil
        unsaved = nil
        checked = nil
        cursor = nil
        terminal = nil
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
            do { try vault.write(nil) }
            catch {
                if let keys, removed, bound.deviceBinding == nil {
                    localRemovalOnly = true
                    try? keys.markRemoval()
                }
            }
            await signedOut()
            try await cache.purge(bound.account)
            throw AuthFailure.storage
        }
        await signedOut()
        try await cache.purge(bound.account)
        guard removed else { throw AuthFailure.storage }
        try changeVault { $0.cleanup.remove(bound.account) }
    }
}
