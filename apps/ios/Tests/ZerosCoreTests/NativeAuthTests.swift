import CryptoKit
import Foundation
import Security
import Testing
@testable import ZerosCore

private final class TestVault: AuthVault, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: AuthRecord?
    private var interrupt = false
    private var readsBeforeFailure: Int?
    private var failures = 0
    private var failingWrites = false
    var empty: Bool { lock.withLock { stored == nil } }
    /// The reads that failed as `failRead(after:)` asked.
    var failedReads: Int { lock.withLock { failures } }
    func interruptNextWrite() { lock.withLock { interrupt = true } }
    /// The read after the next `count` fails, once, as the Keychain can.
    func failRead(after count: Int) { lock.withLock { readsBeforeFailure = count } }
    /// Writes fail and keep nothing until this is turned off, as the Keychain can.
    func failWrites(_ on: Bool) { lock.withLock { failingWrites = on } }
    func read() throws -> AuthRecord? {
        try lock.withLock {
            if let left = readsBeforeFailure {
                readsBeforeFailure = left == 0 ? nil : left - 1
                if left == 0 { failures += 1; throw AuthFailure.storage }
            }
            return stored
        }
    }
    func write(_ record: AuthRecord?) throws {
        try lock.withLock {
            if failingWrites { throw AuthFailure.storage }
            stored = record
            if interrupt { interrupt = false; throw AuthFailure.storage }
        }
    }
}

/// How the provider turns a refresh down: an unknown client, a refusal, or a reply that isn't a token.
enum GrantRefusal: Sendable { case client, forbidden, garbled }
/// How the account read fails after a refresh: a refusal, or a reply that isn't an account.
enum MeFailure: Sendable { case forbidden, garbled }

private actor Script {
    let client = UUID().uuidString
    let sid = UUID().uuidString
    let subject = UUID().uuidString
    let account = UUID().uuidString
    var rotation = UUID().uuidString
    var grants = 0
    var deletes = 0
    var snapshots = 0
    var revokes = 0
    var wrongEmail = false
    var refuseGrant = false
    var failRevoke = false
    var answers: [String] = []
    var lastAccess = ""
    var staleSnapshot = false
    var rateLimits = 0
    var delays: [TimeInterval] = []
    var challenge: String?
    var substitutedSID = false
    var substitutedSub = false
    var otherAccount = false
    var refuseMe = false
    var disabledClient = false
    /// How the provider turns refreshes down; nil answers them.
    var grantRefusal: GrantRefusal?
    func refuseGrants(_ how: GrantRefusal?) { grantRefusal = how }
    /// How /v1/me fails; nil answers it.
    var meFailure: MeFailure?
    func failMe(_ how: MeFailure?) { meFailure = how }
    var upgrade = false
    /// The account waits for its deletion: the server answers nothing but that, until it is restored.
    var deletion: (id: String, state: String)?
    var restores = 0
    /// How the server refuses to restore the account; nil restores it.
    var restoreRefusal: String?
    func delete(_ state: String? = "scheduled") { deletion = state.map { (UUID().uuidString.lowercased(), $0) } }
    func refuseRestore(_ code: String?) { restoreRefusal = code }
    /// Refresh tokens of sessions signed out earlier whose sign-outs are still owed: the provider answers each once,
    /// beside the sign-in's own, for the person signed in here or for `person`.
    var owedRefreshes: Set<String> = []
    var owedSubjects: [String: String] = [:]
    func owe(_ token: String, as person: String? = nil) {
        owedRefreshes.insert(token)
        owedSubjects[token] = person
    }
    /// Whose session each access token the provider issued is, so a revoke can be told by the person it signs out.
    var accessSubjects: [String: String] = [:]
    func requireUpgrade(_ required: Bool = true) { upgrade = required }
    func rejectMe() { refuseMe = true }
    func disableClient() { disabledClient = true }
    var revokeScopes: [String] = []
    /// Revokes wait here until released, as a server slow to answer: all of them, or those of one scope or person.
    var holdingRevokes = false
    var holdingScope: String?
    var holdingSubject: String?
    var held: [CheckedContinuation<Void, Never>] = []
    var waitingRevokes: Int { held.count }
    func holdRevokes(_ on: Bool, scope: String? = nil, of person: String? = nil) {
        holdingRevokes = on; holdingScope = scope; holdingSubject = person
    }
    func releaseRevokes() {
        let waiting = held
        held = []
        for revoke in waiting { revoke.resume() }
    }
    /// Refresh grants wait here until released, as a provider slow to answer.
    var holdingGrants = false
    var heldGrants: [CheckedContinuation<Void, Never>] = []
    var waitingGrants: Int { heldGrants.count }
    func holdGrants(_ on: Bool) { holdingGrants = on }
    func releaseGrants() {
        let waiting = heldGrants
        heldGrants = []
        for grant in waiting { grant.resume() }
    }
    var revokeReplies: [Int] = []
    var emptyRevokeBody = false
    var staleRevoke = false
    func setRevokeReplies(_ statuses: [Int], emptyBody: Bool = false) {
        revokeReplies = statuses; emptyRevokeBody = emptyBody
    }
    func changeBinding(sid: Bool = false, sub: Bool = false, account: Bool = false) {
        substitutedSID = sid; substitutedSub = sub; otherAccount = account
    }
    func setLimit(_ count: Int) { rateLimits = count }
    /// No connection: every request fails before it reaches a server.
    var noNetwork = false
    /// Requests that found none.
    var refused = 0
    func setNetwork(_ reachable: Bool) { noNetwork = !reachable }
    func slept(_ seconds: TimeInterval) { delays.append(seconds) }
    func expectChallenge(_ value: String?) { challenge = value }

    func configure(mismatch: Bool = false, invalid: Bool = false, offline: Bool = false, answers: [String] = []) {
        wrongEmail = mismatch; refuseGrant = invalid; failRevoke = offline; self.answers = answers
    }

    func send(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if noNetwork { refused += 1; throw URLError(.notConnectedToInternet) }
        #expect(req.value(forHTTPHeaderField: "X-Zeros-Client") == "ios/alpha/1.2.3")
        let url = try #require(req.url)
        let body = (try? JSONSerialization.jsonObject(with: req.httpBody ?? Data())) as? [String: String]
        var status = 200
        var headers: [String: String] = [:]
        var json: [String: Any]? = [:]
        switch url.path {
        case "/user_management/authenticate":
            #expect(url.host == "api.workos.com")
            #expect(body?["client_secret"] == nil)
            grants += 1
            if holdingGrants, body?["grant_type"] == "refresh_token" {
                await withCheckedContinuation { heldGrants.append($0) }
            }
            if rateLimits > 0 {
                rateLimits -= 1
                status = 429
                headers["Retry-After"] = "11"
                break
            }
            if grantRefusal == .client { status = 401; json = ["error": "invalid_client"]; break }
            if grantRefusal == .forbidden { status = 403; json = ["error": "forbidden"]; break }
            if grantRefusal == .garbled { json = ["unexpected": true]; break }
            let owed = body?["grant_type"] == "refresh_token" && body?["refresh_token"].map { owedRefreshes.remove($0) != nil } == true
            if body?["grant_type"] == "refresh_token" {
                let matches = owed || body?["refresh_token"] == rotation
                #expect(matches)
            } else if let challenge {
                let verifier = Data((body?["code_verifier"] ?? "").utf8)
                let matches = Data(SHA256.hash(data: verifier)).urlSafe == challenge
                #expect(matches)
            }
            if refuseGrant { status = 400; json = ["error": "invalid_grant"]; break }
            let owner = owed ? body?["refresh_token"].flatMap { owedSubjects.removeValue(forKey: $0) } : nil
            let sub = substitutedSub ? UUID().uuidString : owner ?? subject
            let claims: [String: Any] = ["exp": Date().timeIntervalSince1970 + 3600,
                "sub": sub, "sid": substitutedSID ? UUID().uuidString : sid, "client_id": client]
            let payload = try JSONSerialization.data(withJSONObject: claims).urlSafe
            lastAccess = UUID().uuidString + "." + payload + "." + UUID().uuidString
            accessSubjects[lastAccess] = sub
            let issued = UUID().uuidString
            if !owed { rotation = issued }
            json = ["access_token": lastAccess, "refresh_token": issued,
                    "user": ["id": sub, "email": "fixture@example.invalid", "email_verified": true]]
            // As the provider does: the sign-in's reply names its method, a refresh's leaves it out.
            if body?["grant_type"] == "authorization_code" { json?["authentication_method"] = "GoogleOAuth" }
        case "/v1/me":
            if upgrade { status = 426; json = nil; break }
            if disabledClient {
                status = 401
                json = ["error": ["code": "unauthorized", "message": "Client not enabled [AUTH_CLIENT_ID_REJECTED]"]]
                break
            }
            if refuseMe { status = 401; break }
            if deletion != nil { status = 401; json = ["error": ["code": "account_deleted"]]; break }
            if meFailure == .forbidden { status = 403; json = ["error": ["code": "forbidden"]]; break }
            if meFailure == .garbled { json = ["unexpected": true]; break }
            json = ["user": ["id": otherAccount ? UUID().uuidString : account, "email": wrongEmail ? "other@example.invalid" : "fixture@example.invalid"],
                    "capabilities": ["createOrganization": false, "pro": false], "workspaceAccess": "membership",
                    "organizations": [], "teams": []]
        case "/v1/account/deletion":
            #expect(req.httpMethod == "GET")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer " + lastAccess)
            json = ["deletion": deletion.map {
                ["id": $0.id, "state": $0.state, "target": "account", "purgeAfter": "2026-12-26T09:30:00.000Z"]
            } ?? NSNull()]
        case "/v1/account/deletion/restore":
            #expect(req.httpMethod == "POST")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer " + lastAccess)
            #expect(deletion == nil || body?["requestId"] == deletion?.id)
            restores += 1
            if let restoreRefusal { status = 403; json = ["error": ["code": restoreRefusal]]; break }
            deletion = nil
        case "/v1/auth/snapshot":
            snapshots += 1
            if req.value(forHTTPHeaderField: "Authorization") != "Bearer " + lastAccess { staleSnapshot = true }
            let next = answers.isEmpty ? "ok" : answers.removeFirst()
            if next != "ok" {
                status = next == "offline" ? 503 : 401
                json = ["error": ["code": next]]
            }
        case "/auth/ios-revoke":
            revokes += 1
            revokeScopes.append(body?["scope"] ?? "")
            let bearer = req.value(forHTTPHeaderField: "Authorization") ?? ""
            if bearer != "Bearer " + lastAccess { staleRevoke = true }
            let whose = accessSubjects[String(bearer.dropFirst("Bearer ".count))]
            if holdingRevokes, holdingScope == nil || holdingScope == body?["scope"],
               holdingSubject == nil || holdingSubject == whose {
                await withCheckedContinuation { held.append($0) }
            }
            if !revokeReplies.isEmpty { status = revokeReplies.removeFirst() }
            else if failRevoke { status = 503 }
            switch status {
            case 200: json = emptyRevokeBody ? nil : ["revoked": 1]
            case 400: json = ["error": "bad_request"]
            case 404: json = ["error": "not_found"]
            case 503:
                json = ["error": "maintenance", "message": "Service is temporarily unavailable"]
                headers["Retry-After"] = "30"
            default: break
            }
        case "/v1/cloud-v2/workspaces":
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer " + lastAccess)
            json = ["workspaces": []]
        case "/v1/auth/sessions/revoke-others":
            deletes += 1
        default: Issue.record("Unexpected route"); status = 404
        }
        return try (json.map { try JSONSerialization.data(withJSONObject: $0) } ?? Data(),
                    #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: headers)))
    }
}

private struct Harness {
    let script = Script()
    let vault = TestVault()
    let cache = GRDBChatCache.inMemory()
    func actor(keys: DeviceKeyStore? = nil, now: @escaping @Sendable () -> Date = Date.init,
               events: (@Sendable (URLRequest, EventObserver) async throws -> SecurityEventEnd)? = nil,
               sleep: (@Sendable (TimeInterval) async throws -> Void)? = nil,
               savedIdentity: @escaping @Sendable (ChatCacheKey.Account) async -> CloudMeResponse? = { _ in nil }) -> AuthSession {
        AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: script.client),
                    vault: vault, cache: cache, send: script.send, events: events, now: now,
                    sleep: sleep ?? { await script.slept($0) },
                    keys: keys, savedIdentity: savedIdentity)
    }

    /// Who the saved copy says this iPhone's sign-in belongs to.
    func savedMe(_ id: String) -> CloudMeResponse {
        let json = #"{"user":{"id":"\#(id)","email":"fixture@example.invalid"},"workspaceAccess":"membership","#
            + #""organizations":[],"teams":[],"capabilities":{"createOrganization":false,"pro":false}}"#
        return try! JSONDecoder().decode(CloudMeResponse.self, from: Data(json.utf8))
    }

    /// A read of this account's workspaces, as Home makes.
    func list(_ session: AuthSession, account: String? = nil) async throws -> Data {
        let request = URLRequest(url: NativeAuthConfig(channel: .alpha, version: "1.2.3", clientID: script.client).api
            .appending(path: "v1/cloud-v2/workspaces"))
        return try await session.cloudRead(request, owner: .init(environment: "alpha", accountID: account ?? script.account),
                                           route: .list)
    }

    func callback(_ start: URL, matching: Bool = true, fields: String? = nil) throws -> URL {
        let items = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let state = try #require(items.first { $0.name == "state" }?.value)
        #expect(state.hasPrefix("zeros-ios-alpha."))
        #expect(items.first { $0.name == "code_challenge" }?.value?.count == 43)
        let received = matching ? state : String(state.dropLast()) + (state.last == "x" ? "y" : "x")
        return try #require(URL(string: "zeros-ios-alpha://auth/callback#" + (fields ?? "code=" + UUID().uuidString)
                                + "&state=" + received))
    }

    func login(_ session: AuthSession) async throws {
        let start = try await session.begin()
        let items = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems
        await script.expectChallenge(items?.first(where: { $0.name == "code_challenge" })?.value)
        _ = try await session.complete(callback(start))
    }

    /// A launch: the saved sign-in restored, then the owed sign-outs it sends once it is done.
    func launch() async throws -> CloudMeResponse? {
        let session = actor()
        let me = try await session.restore()
        await session.owedSignOutsSent()
        return me
    }

    /// Signed out of every session while the server couldn't hear it, then signed in again as the same person: the
    /// sign-in here and an owed sign-out of every session that would end it, the provider answering its token once.
    func signInOwingSignOutEverywhere(_ session: AuthSession) async throws {
        try await login(session)
        await script.configure(offline: true)
        #expect(try await session.signOutOutcome(.all) == .owed)
        await script.owe(try #require(try vault.read()?.pending.first?.bound.refresh))
        try await login(session)
        await script.owe(try #require(try vault.read()?.pending.first?.bound.refresh))
        await script.configure()
    }

    /// The same, then a launch with no connection opening on the saved copy, and the connection back.
    func openOnTheSavedCopyOwingSignOutEverywhere() async throws -> AuthSession {
        try await signInOwingSignOutEverywhere(actor())
        await script.setNetwork(false)
        let account = script.account, me = savedMe(account)
        let relaunched = actor(savedIdentity: { owner in owner.accountID == account ? me : nil })
        await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
        await relaunched.owedSignOutsSent()
        #expect(await relaunched.restoreSaved()?.user.id == account)
        #expect(try vault.read()?.pending.map(\.scope) == [.all], "still owed while offline")
        await script.setNetwork(true)
        return relaunched
    }

    func wasPurged() async -> Bool {
        let key = ChatCacheKey(environment: "alpha", accountID: script.account, organizationID: "org", workspaceID: "w", chatID: "c")
        do { _ = try await cache.read(key); return false } catch ChatCacheError.accountPurged { return true } catch { return false }
    }
}

/// Counts calls made from any thread.
private final class Tally: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0
    func add() { lock.withLock { value += 1 } }
    var count: Int { lock.withLock { value } }
}

/// Waits, up to two seconds, until `done` holds.
private func waitUntil(_ done: () async -> Bool) async throws {
    for _ in 0..<200 {
        if await done() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("Timed out waiting")
}

private final class LoginClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value = Date()
    func now() -> Date { lock.withLock { value } }
    func advance(_ interval: TimeInterval) { lock.withLock { value.addTimeInterval(interval) } }
}

struct NativeAuthTests {
    @Test func cancelledSubmissionCannotCrossPendingBearerRefresh() async throws {
        let h = Harness(), clock = LoginClock(), attempts = Tally()
        let session = h.actor(now: clock.now)
        try await h.login(session)
        clock.advance(3_650)
        await h.script.holdGrants(true)
        let sending = Task {
            var request = URLRequest(url: NativeAuthConfig(channel: .alpha, version: "1.2.3", clientID: h.script.client).api
                .appending(path: "v1/cloud-v2/workspaces"))
            request.httpMethod = "POST"
            return try await session.cloudRead(request, owner: .init(environment: "alpha", accountID: h.script.account),
                                               route: .create, beforeSend: { attempts.add() })
        }
        try await waitUntil { await h.script.waitingGrants == 1 }
        #expect(attempts.count == 0)
        sending.cancel()
        await h.script.releaseGrants()
        await #expect(throws: CancellationError.self) { _ = try await sending.value }
        #expect(attempts.count == 0)
    }

    @Test func eventsUpgradeStopsAnAlreadyScheduledRefreshRetry() async throws {
        let h = Harness()
        let opened = AsyncStream<Void>.makeStream(), returnUpgrade = AsyncStream<Void>.makeStream()
        let backingOff = AsyncStream<Void>.makeStream(), resume = AsyncStream<Void>.makeStream()
        let session = AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: h.script.client),
                                  vault: h.vault, cache: h.cache, send: h.script.send, events: { _, _ in
            opened.continuation.finish()
            for await _ in returnUpgrade.stream {}
            throw AuthFailure.upgradeRequired(nil)
        }, now: Date.init, sleep: { _ in
            backingOff.continuation.finish()
            for await _ in resume.stream {}
        })
        try await h.login(session)
        let issued = try await session.access()
        let monitor = Task { await session.monitorForeground() }
        for await _ in opened.stream {}
        await h.script.setLimit(1)
        let refresh = Task { try await session.afterUnauthorized(issued) }
        for await _ in backingOff.stream {}
        returnUpgrade.continuation.finish()
        await monitor.value
        resume.continuation.finish()
        await #expect(throws: AuthFailure.upgradeRequired(nil)) { _ = try await refresh.value }
        #expect(await h.script.grants == 2)
        #expect(try h.vault.read()?.active != nil)
        #expect(await h.script.revokes == 0)
    }

    @Test func upgradeDuringBindingDoesNotRevokeUntilExplicitSignOut() async throws {
        let h = Harness(), session = h.actor()
        await h.script.requireUpgrade()
        await #expect(throws: AuthFailure.upgradeRequired(nil)) { try await h.login(session) }
        #expect(try h.vault.read()?.unbound != nil)
        #expect(await h.script.revokes == 0)
        #expect(await h.script.grants == 1)
        #expect(try await session.signOut(.current))
        #expect(await h.script.revokes == 1)
    }

    /// The day is the server's (`purgeAfter`), and the account is the one that signed in.
    private func condemned(_ h: Harness) -> AuthFailure {
        .deletionScheduled(AccountDeletion(email: "fixture@example.invalid", date: Date(timeIntervalSince1970: 1_798_277_400)))
    }

    @Test func anAccountThatWaitsForItsDeletionIsRestoredAndSignedIn() async throws {
        let h = Harness(), session = h.actor()
        await h.script.delete()
        await #expect(throws: condemned(h)) { try await h.login(session) }
        #expect(await h.script.revokes == 0, "the session still has to restore the account")
        #expect(h.vault.empty, "nothing is kept: a relaunch asks to sign in again")
        #expect(await session.signIn() == nil)
        #expect(try await session.restoreAccount().user.id == h.script.account)
        #expect(await h.script.restores == 1)
        #expect(try h.vault.read()?.active != nil)
        #expect(await session.signIn()?.method == "GoogleOAuth")
        _ = try await h.list(session)
        await #expect(throws: AuthFailure.signedOut) { _ = try await session.restoreAccount() }
    }

    @Test func aRefusedRestoreKeepsAskingAndLeavingEndsTheSession() async throws {
        let h = Harness(), session = h.actor()
        await h.script.delete()
        await #expect(throws: condemned(h)) { try await h.login(session) }
        await h.script.refuseRestore("reauthentication_required")
        await #expect(throws: AuthHTTPError.self) { _ = try await session.restoreAccount() }
        await h.script.refuseRestore(nil)
        await h.script.setNetwork(false)
        await #expect(throws: (any Error).self) { _ = try await session.restoreAccount() }
        await h.script.setNetwork(true)
        await session.leaveAccount()
        #expect(try h.vault.read()?.pending.map(\.scope) == [.current], "owed until the server hears it")
        try await waitUntil { h.vault.empty }
        #expect(await h.script.revokes == 1)
        #expect(await h.script.deletion != nil, "the account goes on its day, as asked")
        await #expect(throws: AuthFailure.signedOut) { _ = try await session.restoreAccount() }
        // Another sign-in can begin at once.
        await #expect(throws: condemned(h)) { try await h.login(session) }
    }

    @Test func anExpiredSessionRefreshesBeforeItRestoresTheAccount() async throws {
        let h = Harness(), clock = LoginClock(), session = h.actor(now: clock.now)
        await h.script.delete()
        await #expect(throws: condemned(h)) { try await h.login(session) }
        clock.advance(3600)
        _ = try await session.restoreAccount()
        #expect(await h.script.grants == 2)
    }

    @Test func leavingWithoutAConnectionIsHeardAtTheNextLaunch() async throws {
        let h = Harness(), session = h.actor()
        await h.script.delete()
        await #expect(throws: condemned(h)) { try await h.login(session) }
        await h.script.setNetwork(false)
        await session.leaveAccount()
        try await waitUntil { await h.script.refused > 0 }
        #expect(try h.vault.read()?.pending.count == 1)
        await h.script.setNetwork(true)
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == 1)
        #expect(h.vault.empty)
    }

    @Test func aNewSignInEndsTheOneThatWaitedBeforeIt() async throws {
        let h = Harness(), session = h.actor()
        await h.script.delete()
        await #expect(throws: condemned(h)) { try await h.login(session) }
        await h.script.owe(h.script.rotation)
        await h.script.changeBinding(sid: true)
        await #expect(throws: condemned(h)) { try await h.login(session) }
        try await waitUntil { await h.script.owedRefreshes.isEmpty }
        try await waitUntil { h.vault.empty }
    }

    @Test func anAccountRestoredElsewhereOpens() async throws {
        let h = Harness(), session = h.actor()
        await h.script.delete()
        await #expect(throws: condemned(h)) { try await h.login(session) }
        await h.script.refuseRestore("deletion_not_pending")
        await h.script.delete(nil)
        #expect(try await session.restoreAccount().user.id == h.script.account)
    }

    @Test func anAccountAlreadyBeingDeletedOnlyFailsToSignIn() async throws {
        let h = Harness(), session = h.actor()
        await h.script.delete("purging")
        await #expect(throws: AuthFailure.binding) { try await h.login(session) }
        #expect(await h.script.revokes == 1)
        #expect(h.vault.empty)
    }

    @Test func anOutdatedVersionKnowsWhoseSavedCopyItShows() async throws {
        let h = Harness()
        try await h.login(h.actor())
        await h.script.requireUpgrade()
        let account = h.script.account
        let saved: @Sendable (ChatCacheKey.Account) async -> CloudMeResponse? = {
            $0.accountID == account ? h.savedMe(account) : nil
        }
        let old = h.actor(savedIdentity: saved)
        #expect(await old.outdatedOwner() == nil, "only once the server refused this version")
        await #expect(throws: AuthFailure.upgradeRequired(nil)) { _ = try await old.restore() }
        #expect(await old.outdatedOwner()?.user.id == account)
        // It shows what was saved, and reads nothing.
        await #expect(throws: AuthFailure.upgradeRequired(nil)) { _ = try await h.list(old) }
        #expect(await h.actor(savedIdentity: { _ in nil }).outdatedOwner() == nil)
    }

    @Test(arguments: [false, true]) func anUpdatedBuildCanRestoreWithoutBrowserSignIn(alreadyBound: Bool) async throws {
        let h = Harness()
        if alreadyBound { try await h.login(h.actor()) }
        await h.script.requireUpgrade()
        let old = h.actor()
        await #expect(throws: AuthFailure.upgradeRequired(nil)) {
            if alreadyBound { _ = try await old.restore() } else { try await h.login(old) }
        }
        let stored = try #require(try h.vault.read())
        #expect((stored.active != nil) == alreadyBound)
        #expect((stored.unbound != nil) != alreadyBound)
        await h.script.requireUpgrade(false)
        let upgraded = h.actor()
        #expect(try await upgraded.restore()?.user.id == h.script.account)
        #expect(try h.vault.read()?.unbound == nil)
        #expect(await h.script.revokes == 0)
        // The rebind keeps how and when this device first signed in.
        #expect(await upgraded.signIn()?.method == "GoogleOAuth")
        #expect(await upgraded.signIn()?.since != nil)
    }

    @Test func foregroundEventsAreHintsAndResumeFromCompletedFrames() async throws {
        let h = Harness()
        let session = h.actor(events: { request, _ in
            #expect(request.url?.path == "/v1/auth/events")
            #expect(request.value(forHTTPHeaderField: "X-Zeros-Client") == "ios/alpha/1.2.3")
            let hasBearer = request.value(forHTTPHeaderField: "Authorization") != nil
            #expect(hasBearer)
            var parser = SecurityEventParser()
            if let id = request.value(forHTTPHeaderField: "Last-Event-ID") {
                #expect(id == "9")
                for line in ["event: session.revoked", "id: 10", "data: {}", ""] { parser.consume(line) }
            } else {
                for line in ["event: ready", "", "event: catalog.changed", "id: 9", "",
                             "event: account.revoked", "id: 10"] { parser.consume(line) }
                #expect(!parser.end.authorityHint)
            }
            return parser.end
        })
        try await h.login(session)
        await h.script.configure(answers: ["account_deleted"])
        await session.monitorForeground()
        #expect(await h.script.snapshots == 1)
        #expect(await !h.script.staleSnapshot)
        #expect(await h.wasPurged())
    }

    @Test func expiryAndReplayDoNotExchange() async throws {
        let h = Harness(), date = Date()
        let config = NativeAuthConfig(channel: .alpha, version: "1", clientID: h.script.client)
        let attempt = AuthorizationAttempt(config: config, now: date)
        let callback = try h.callback(attempt.start(config, fresh: true))
        #expect(throws: AuthFailure.timeout) {
            _ = try attempt.code(from: callback, scheme: config.scheme, now: date.addingTimeInterval(600))
        }
        let session = h.actor()
        let bound = try await h.callback(session.begin())
        _ = try await session.complete(bound)
        await #expect(throws: AuthFailure.callback) { _ = try await session.complete(bound) }
        #expect(await h.script.grants == 1)
    }

    /// The Account screen says how and when this iPhone signed in: a refresh and a relaunch keep both.
    @Test func signInMethodAndDateSurviveRefreshAndRelaunch() async throws {
        let h = Harness(), clock = LoginClock()
        let signedIn = clock.now()
        let session = h.actor(now: { clock.now() })
        #expect(await session.signIn() == nil)
        try await h.login(session)
        #expect(await session.signIn() == AuthSignIn(method: "GoogleOAuth", since: signedIn))
        clock.advance(600)
        _ = try await session.afterUnauthorized(session.access())
        #expect(await h.script.grants == 2)
        let relaunched = h.actor(now: { clock.now() })
        #expect(try await relaunched.restore() != nil)
        #expect(await relaunched.signIn() == AuthSignIn(method: "GoogleOAuth", since: signedIn))
        _ = try await relaunched.signOut(.current)
        #expect(await relaunched.signIn() == nil)
    }

    @Test func interruptedImmediatelyAfterRotationRelaunchesWithReplacement() async throws {
        let h = Harness(), session = h.actor()
        try await h.login(session)
        let stale = try await session.access()
        h.vault.interruptNextWrite()
        await #expect(throws: AuthFailure.storage) { _ = try await session.afterUnauthorized(stale) }
        let me = try await h.actor().restore()
        #expect(me?.user.id == h.script.account)
        #expect(await h.script.grants == 3)
    }

    @Test(arguments: ["sid", "sub", "account"])
    func restoredSessionRejectsSwappedBinding(_ field: String) async throws {
        let h = Harness()
        try await h.login(h.actor())
        await h.script.changeBinding(sid: field == "sid", sub: field == "sub", account: field == "account")
        await #expect(throws: AuthFailure.binding) { _ = try await h.actor().restore() }
        #expect(await h.script.revokes == 1)
        #expect(await h.wasPurged())
    }

    @Test func refreshHonoursRetryAfterAndStopsAtThreeAttempts() async throws {
        let h = Harness(), session = h.actor()
        try await h.login(session)
        let rejected = try await session.access()
        await h.script.setLimit(3)
        await #expect(throws: AuthFailure.unavailable) { _ = try await session.afterUnauthorized(rejected) }
        #expect(await h.script.grants == 4)
        #expect(await h.script.delays == [11, 11])
        #expect(await !h.wasPurged())
        let replacement = try await session.access()
        let changed = replacement != rejected
        #expect(changed)
    }

    @Test func keychainLayoutIsDeviceOnlyAndIsolatedPerChannel() {
        for channel in [AppChannel.alpha, .production] {
            let group = "TEST." + channel.rawValue + ".shared"
            let vault = KeychainAuthVault(group: group)
            #expect(vault.query[kSecAttrAccessGroup as String] as? String == group)
            #expect(vault.query[kSecAttrService as String] as? String == "build.zeros.ios.auth")
            #expect(vault.query[kSecAttrSynchronizable as String] as? Bool == false)
            #expect(vault.protection[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        }
    }

    @Test func stateMismatchConsumesAttemptAndCancelNeverExchanges() async throws {
        let h = Harness(), s = h.actor()
        let start = try await s.begin()
        let mismatch = try h.callback(start, matching: false), replay = try h.callback(start)
        await #expect(throws: AuthFailure.self) { _ = try await s.complete(mismatch) }
        await #expect(throws: AuthFailure.self) { _ = try await s.complete(replay) }
        let cancelled = try await s.begin()
        await s.cancel()
        await #expect(throws: AuthFailure.self) { _ = try await s.complete(h.callback(cancelled)) }
        #expect(await h.script.grants == 0)
    }

    @Test(arguments: [
        ("error=provider_error", true, AuthFailure.providerDenied),
        ("error=provider_error", false, .callback),
        ("error=provider_error&state=duplicate", true, .callback),
        ("error=provider_error&code=mixed", true, .callback),
        ("error=provider_error&error=provider_error", true, .callback),
        ("error=unknown", true, .callback),
    ])
    func denialRequiresBoundStateAndConsumesAttempt(_ fields: String, _ matching: Bool, _ failure: AuthFailure) async throws {
        let h = Harness(), s = h.actor()
        let start = try await s.begin()
        let denied = try h.callback(start, matching: matching, fields: fields)
        await #expect(throws: failure) { _ = try await s.complete(denied) }
        await #expect(throws: AuthFailure.callback) { _ = try await s.complete(h.callback(start)) }
        #expect(await h.script.grants == 0)
        #expect(h.vault.empty)
    }

    @Test func exchangeFailureAndBindingMismatchNeverPersist() async throws {
        let h = Harness(), s = h.actor()
        await h.script.configure(invalid: true)
        await #expect(throws: AuthFailure.self) { try await h.login(s) }
        await h.script.configure(mismatch: true)
        await #expect(throws: AuthFailure.self) { try await h.login(s) }
        #expect(await h.script.revokes == 1)
        #expect(h.vault.empty)
    }

    @Test(arguments: [false, true])
    func disabledClientAtBindingDiscardsCredentialsWithoutFollowUp(_ restoring: Bool) async throws {
        let h = Harness(), s = h.actor()
        if restoring { try await h.login(s) }
        let session = h.actor()
        await h.script.disableClient()
        await #expect(throws: AuthFailure.clientDisabled) {
            if restoring { _ = try await session.restore() } else { try await h.login(session) }
        }
        await #expect(throws: AuthFailure.signedOut) { _ = try await session.access() }
        #expect(h.vault.empty)
        #expect(try await h.actor().restore() == nil)
        #expect(await h.script.grants == (restoring ? 2 : 1))
        #expect(await h.script.snapshots == 0)
        #expect(await h.script.revokes == 0)
    }

    @Test(arguments: [
        (401, "unauthorized", "Different text [AUTH_CLIENT_ID_REJECTED]", true),
        (401, "unauthorized", "AUTH_CLIENT_ID_REJECTED", false),
        (401, "unauthorized", "[AUTH_CLIENT_ID_REJECTED_OTHER]", false),
        (401, "session_revoked", "[AUTH_CLIENT_ID_REJECTED]", false),
        (403, "unauthorized", "[AUTH_CLIENT_ID_REJECTED]", false),
    ])
    func disabledClientRequiresExactServerMarker(_ status: Int, _ code: String, _ message: String, _ disabled: Bool) throws {
        let url = URL(string: "https://fixture.invalid/v1/me")!
        let response = try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
        let data = try JSONSerialization.data(withJSONObject: ["error": ["code": code, "message": message]])
        #expect(AuthHTTPError(response, data: data).clientDisabled == disabled)
    }

    @Test func lateRefusalFromAnotherLoginNeverGetsCurrentCredentials() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        let old = try await s.access()
        #expect(try await s.signOut(.current))
        try await h.login(s)
        await #expect(throws: AuthFailure.signedOut) { _ = try await s.afterUnauthorized(old) }
        await #expect(throws: AuthFailure.signedOut) { try await s.socketClosed(4001, using: old) }
        #expect(await h.script.grants == 2)
        #expect(await h.script.snapshots == 0)
    }

    @Test func concurrentRefusalsRefreshOnceAndRelaunchUsesDurableRotation() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        let first = try await s.access()
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<10 { group.addTask { _ = try await s.afterUnauthorized(first) } }
            try await group.waitForAll()
        }
        #expect(await h.script.grants == 2)
        let resumed = h.actor()
        let me = try await resumed.restore()
        #expect(me?.user.id == h.script.account)
        await h.script.configure(invalid: true)
        await #expect(throws: AuthFailure.self) { _ = try await resumed.afterUnauthorized(resumed.access()) }
        #expect(await h.wasPurged())
    }

    @Test(arguments: [
        (["session_revoked", "session_revoked"], true, 2),
        (["session_revoked", "ok"], false, 2),
        (["session_revoked", "offline"], false, 2),
        (["account_deleted"], true, 1),
        (["offline"], false, 1),
    ]) func freshSnapshotOnly(_ answers: [String], _ purged: Bool, _ count: Int) async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(answers: answers)
        _ = try? await s.socketClosed(4002, using: s.access())
        #expect(await h.script.snapshots == count)
        #expect(await !h.script.staleSnapshot)
        #expect(await h.wasPurged() == purged)
    }

    @Test func failedRefreshNeverSnapshots() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(invalid: true)
        _ = try? await s.socketClosed(4001, using: s.access())
        #expect(await h.script.snapshots == 0)
        #expect(await h.wasPurged())
    }

    @Test func launchWithARevokedServerSessionPurgesWithoutPublishing() async throws {
        let h = Harness()
        try await h.login(h.actor())
        await h.script.rejectMe()
        await h.script.configure(answers: ["session_revoked", "session_revoked"])
        let next = h.actor()
        await #expect(throws: AuthFailure.signedOut) { _ = try await next.restore() }
        await #expect(throws: AuthFailure.signedOut) { _ = try await next.access() }
        #expect(await !h.script.staleSnapshot)
        #expect(await h.wasPurged())
    }

    /// "Other devices sign out when you're online": a wider sign-out the server didn't hear is sent at each launch,
    /// with the refresh token each try rotated to, until the server answers. It never signs this device back in.
    @Test func anUnheardSignOutIsSentAtEachLaunchUntilTheServerAnswers() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        try await s.revokeOthers()
        #expect(await h.script.deletes == 1)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        #expect(await h.wasPurged())
        // Still unreachable at the next launch: it stays owed.
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == 2)
        #expect(!h.vault.empty)
        // The provider can't be reached either: the same token waits for the launch after.
        await h.script.setLimit(1)
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == 2)
        #expect(!h.vault.empty)
        // Online again: the server hears it, and nothing is left to send.
        await h.script.configure()
        #expect(try await h.launch() == nil)
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == 3)
        #expect(await h.script.revokeScopes == ["all", "all", "all"])
        #expect(await !h.script.staleRevoke)
        #expect(h.vault.empty)
    }

    /// A refusal or a session that is already gone settles it: the app stops sending it.
    @Test(arguments: [true, false])
    func anUnheardSignOutStopsOnceTheServerRefusesItOrTheSessionIsGone(_ refused: Bool) async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        await h.script.configure(invalid: !refused)
        if refused { await h.script.setRevokeReplies([403]) }
        #expect(try await h.launch() == nil)
        #expect(h.vault.empty)
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == (refused ? 2 : 1))
    }

    /// A provider that turns the owed sign-out's refresh down has answered, as it would have at sign-out: the app stops
    /// sending it instead of trying again at every launch.
    @Test(arguments: [GrantRefusal.client, .forbidden, .garbled])
    func anUnheardSignOutStopsOnceTheProviderTurnsItsRefreshDown(_ how: GrantRefusal) async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        await h.script.configure()
        await h.script.refuseGrants(how)
        let grants = await h.script.grants
        #expect(try await h.launch() == nil)
        #expect(h.vault.empty)
        #expect(try await h.launch() == nil)
        #expect(await h.script.grants == grants + 1, "an answer isn't asked again at the next launch")
    }

    /// A server slow to answer an owed sign-out never holds the app at its opening screen: the launch ends first and the
    /// sign-out is sent after it. The refresh token it was rotated to is kept before it is sent, so a launch cut short
    /// there leaves the next one a token the provider still takes.
    @Test func aLaunchNeverWaitsForAnOwedSignOut() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        await h.script.configure()
        await h.script.holdRevokes(true)
        let cut = h.actor(), launched = Tally()
        let launch = Task { if try await cut.restore() == nil { launched.add() } }
        try await waitUntil { await h.script.waitingRevokes == 1 }
        try await waitUntil { launched.count == 1 }
        let rotated = await h.script.rotation
        #expect(try h.vault.read()?.pending.first?.bound.refresh == rotated)
        // That launch ends while the server still holds its sign-out; the next one sends it with the kept token.
        await h.script.holdRevokes(false)
        #expect(try await h.launch() == nil)
        #expect(h.vault.empty)
        await h.script.releaseRevokes()
        try await launch.value
        await cut.owedSignOutsSent()
        #expect(await h.script.revokes == 3)
        #expect(h.vault.empty)
    }

    /// A sign-out from Update required that the server didn't hear waits with the other owed sign-outs, so signing in
    /// again works at once, and the next launch sends it.
    @Test func anUnheardSignOutOfAnUnboundSignInLeavesSignInOpen() async throws {
        let h = Harness(), session = h.actor()
        await h.script.requireUpgrade()
        await #expect(throws: AuthFailure.upgradeRequired(nil)) { try await h.login(session) }
        await h.script.configure(offline: true)
        #expect(try await session.signOutOutcome(.current) == .owed)
        #expect(try h.vault.read()?.unbound == nil)
        #expect(try h.vault.read()?.pending.count == 1)
        _ = try await session.begin()
        await h.script.configure()
        await h.script.requireUpgrade(false)
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == 2)
        #expect(await h.script.revokeScopes.last == "current")
        #expect(h.vault.empty)
    }

    /// A sign-out of every session that the server hasn't heard yet would also end a sign-in of the same person made
    /// after it, once it lands. Signing in again gives it its try first, and a launch that restores that person's
    /// sign-in sends it before the restore, as it would have gone at sign-out.
    @Test func anOwedSignOutOfEverySessionGoesBeforeASignInItWouldEnd() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        let revokes = await h.script.revokes
        // The server still can't be reached when you sign in again: the owed sign-out is tried first, stays owed, and
        // the sign-in goes on. The provider answers its token once, beside the new sign-in's own.
        await h.script.owe(try #require(try h.vault.read()?.pending.first?.bound.refresh))
        try await h.login(s)
        #expect(await h.script.revokes == revokes + 1)
        #expect(try h.vault.read()?.pending.count == 1)
        #expect(try h.vault.read()?.active != nil)

        // Online at the next launch: it goes before the sign-in it would end is restored.
        await h.script.owe(try #require(try h.vault.read()?.pending.first?.bound.refresh))
        await h.script.configure()
        await h.script.holdRevokes(true)
        let grants = await h.script.grants
        let relaunched = h.actor(), restored = Tally()
        let launch = Task {
            _ = try await relaunched.restore()
            restored.add()
        }
        try await waitUntil { await h.script.waitingRevokes == 1 }
        #expect(restored.count == 0)
        #expect(await h.script.grants == grants + 1, "only the owed sign-out's token was refreshed so far")
        await h.script.holdRevokes(false)
        await h.script.releaseRevokes()
        try await launch.value
        #expect(restored.count == 1)
        #expect(await h.script.revokes == revokes + 2)
        #expect(await h.script.revokeScopes.suffix(2) == ["all", "all"])
        #expect(try h.vault.read()?.pending.isEmpty == true)
        // That launch had its try at the owed sign-outs, so nothing more goes in the background.
        await relaunched.owedSignOutsSent()
        #expect(await h.script.revokes == revokes + 2)
    }

    /// Only the owed sign-out of every session of the person signed in here goes first, at sign-in and at launch. Any
    /// other owed sign-out still goes after the launch, so a server slow to answer it never holds the opening screen.
    /// One that went first and still wasn't heard isn't sent again after the launch: landing then, it would end the
    /// sign-in just restored.
    @Test func onlyTheSignOutASignInWaitsForGoesFirst() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.current) == .owed)
        await h.script.configure()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        let owe = {
            for item in try h.vault.read()?.pending ?? [] { await h.script.owe(item.bound.refresh) }
        }
        // Still unreachable when you sign in again: only the sign-out of every session has its try first.
        try await owe()
        var revokes = await h.script.revokes
        try await h.login(s)
        #expect(await h.script.revokes == revokes + 1)
        #expect(await h.script.revokeScopes.last == "all")
        #expect(try h.vault.read()?.pending.count == 2)

        // Online at the next launch, with the server busy for the first and slow to answer the other: the launch
        // ends without the other, and the first waits for the launch after.
        try await owe()
        await h.script.configure()
        await h.script.setRevokeReplies([503])
        await h.script.holdRevokes(true, scope: "current")
        revokes = await h.script.revokes
        let relaunched = h.actor(), restored = Tally()
        let launch = Task { if try await relaunched.restore() != nil { restored.add() } }
        try await waitUntil { await h.script.waitingRevokes == 1 }
        try await waitUntil { restored.count == 1 }
        #expect(await h.script.revokeScopes.suffix(2) == ["all", "current"])
        await h.script.holdRevokes(false)
        await h.script.releaseRevokes()
        try await launch.value
        await relaunched.owedSignOutsSent()
        #expect(await h.script.revokes == revokes + 2)
        #expect(try h.vault.read()?.pending.map(\.scope) == [.all])
        #expect(try h.vault.read()?.active != nil)
    }

    /// Signing in waits for an owed sign-out of every session, never for a slow answer to another owed sign-out.
    @Test func aSignInNeverWaitsForAnotherOwedSignOut() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.current) == .owed)
        await h.script.configure()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        let everywhere = { try h.vault.read()?.pending.first { $0.scope == .all }?.bound.refresh }
        // A launch signed out, online again: the server is busy for the sign-out of every session and slow to answer
        // the other one.
        for item in try h.vault.read()?.pending ?? [] { await h.script.owe(item.bound.refresh) }
        let first = try everywhere()
        await h.script.configure()
        await h.script.setRevokeReplies([503])
        await h.script.holdRevokes(true, scope: "current")
        let relaunched = h.actor(), before = await h.script.revokeScopes.count
        #expect(try await relaunched.restore() == nil)
        try await waitUntil { await h.script.waitingRevokes == 1 }
        try await waitUntil { await h.script.revokeScopes.dropFirst(before).contains("all") }
        // Signing in gives the sign-out of every session one more try, then goes on while the other is still unheard.
        let kept = try #require(try everywhere())
        #expect(kept != first)
        await h.script.owe(kept)
        let started = Tally()
        let signIn = Task {
            _ = try await relaunched.begin()
            started.add()
        }
        try await waitUntil { started.count == 1 }
        #expect(await h.script.waitingRevokes == 1)
        #expect(try everywhere() == nil)
        await h.script.holdRevokes(false)
        await h.script.releaseRevokes()
        try await signIn.value
        await relaunched.owedSignOutsSent()
        #expect(h.vault.empty)
    }

    /// A launch tried again from its opening screen gives the sign-out of every session of the person signed in here
    /// its try, and never waits for another person's that a server is slow to answer.
    @Test func aRetriedLaunchNeverWaitsForAnotherPersonsSignOut() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        await h.script.owe(try #require(try h.vault.read()?.pending.first?.bound.refresh))
        try await h.login(s)
        await h.script.owe(try #require(try h.vault.read()?.pending.first?.bound.refresh))
        // Someone else signed out of every session here earlier, and the server didn't hear that either.
        var record = try #require(try h.vault.read())
        let other = UUID().uuidString, theirs = UUID().uuidString
        let account = ChatCacheKey.Account(environment: try #require(record.active).account.environment,
                                           accountID: UUID().uuidString)
        record.pending.append(PendingRevoke(bound: BoundRefresh(account: account, sub: other, sid: h.script.sid,
                                                                refresh: theirs), scope: .all))
        try h.vault.write(record)
        await h.script.owe(theirs, as: other)

        // Online at the next launch, but the provider is busy for this person's sign-out and for the restore, so the
        // launch fails. The other person's sign-out goes after it, and the server is slow to answer it.
        await h.script.configure()
        await h.script.setLimit(4)
        await h.script.holdRevokes(true, of: other)
        let relaunched = h.actor()
        await #expect(throws: AuthFailure.unavailable) { try await relaunched.restore() }
        try await waitUntil { await h.script.waitingRevokes == 1 }
        // Try again: this person's sign-out goes first, and the launch ends while the other one is still held.
        let retried = Tally()
        let retry = Task { if try await relaunched.restore() != nil { retried.add() } }
        try await waitUntil { retried.count == 1 }
        #expect(await h.script.waitingRevokes == 1)
        #expect(try h.vault.read()?.pending.map(\.bound.sub) == [other])
        await h.script.holdRevokes(false)
        await h.script.releaseRevokes()
        try await retry.value
        await relaunched.owedSignOutsSent()
        #expect(await h.script.revokeScopes.suffix(2) == ["all", "all"])
        #expect(try h.vault.read()?.pending.isEmpty == true)
        #expect(try h.vault.read()?.active != nil)
    }

    /// A read of the saved sign-in that fails, wherever it falls, never counts as no sign-out owed: a launch restores
    /// the sign-in only once the owed sign-out of every session of its person had its try, and never sends it after.
    @Test(arguments: 0..<20) func noFailedReadLetsALaunchRestoreBeforeTheSignOutItWaitsFor(failing read: Int) async throws {
        let h = Harness()
        try await h.signInOwingSignOutEverywhere(h.actor())
        let revokes = await h.script.revokes
        h.vault.failRead(after: read)
        let relaunched = h.actor()
        let restored = try? await relaunched.restore()
        let first = await h.script.revokes - revokes
        await relaunched.owedSignOutsSent()
        if restored != nil {
            #expect(first == 1, "the sign-out went before the sign-in was restored")
            #expect(await h.script.revokes - revokes == first, "nothing went after it")
        }
        if read == 19 { #expect(h.vault.failedReads == 0, "the reads tried cover the whole launch") }
    }

    /// Signing in, the same holds: wherever a read fails, the sign-in begins only once the owed sign-out of every
    /// session had its try.
    @Test(arguments: 0..<10) func noFailedReadLetsASignInGoBeforeTheSignOutItWaitsFor(failing read: Int) async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.all) == .owed)
        await h.script.owe(try #require(try h.vault.read()?.pending.first?.bound.refresh))
        await h.script.configure()
        let revokes = await h.script.revokes
        h.vault.failRead(after: read)
        if (try? await s.begin()) != nil {
            #expect(await h.script.revokes == revokes + 1, "the sign-out went before the sign-in began")
            #expect(await h.script.revokeScopes.last == "all")
        }
        if read == 9 { #expect(h.vault.failedReads == 0, "the reads tried cover the whole sign-in") }
    }

    /// One saved by an earlier build, with the unbound sign-in itself, moves to the owed sign-outs at launch.
    @Test func anEarlierBuildsUnheardUnboundSignOutIsSentAtLaunch() async throws {
        let h = Harness()
        await h.script.requireUpgrade()
        await #expect(throws: AuthFailure.upgradeRequired(nil)) { try await h.login(h.actor()) }
        var record = try #require(try h.vault.read())
        record.unbound?.revoke = .all
        try h.vault.write(record)
        await h.script.requireUpgrade(false)
        let next = h.actor()
        #expect(try await next.restore() == nil)
        _ = try await next.begin()
        await next.owedSignOutsSent()
        #expect(await h.script.revokes == 1)
        #expect(await h.script.revokeScopes == ["all"])
        #expect(h.vault.empty)
    }

    @Test(arguments: [3_570.0, 3_650.0])
    func signOutAfterSuspensionRefreshesBeforeFirstRevoke(_ elapsed: Double) async throws {
        let h = Harness(), clock = LoginClock()
        let s = h.actor(now: clock.now)
        try await h.login(s)
        clock.advance(elapsed)
        #expect(try await s.signOut(.current))
        #expect(await h.script.grants == 2)
        #expect(await h.script.revokes == 1)
        #expect(await !h.script.staleRevoke)
        #expect(h.vault.empty)
        #expect(await h.wasPurged())
    }

    @Test func signOutRetriesUnauthorizedOnceWithRotatedGrant() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.setRevokeReplies([401, 200])
        #expect(try await s.signOut(.all))
        #expect(await h.script.grants == 2)
        #expect(await h.script.revokeScopes == ["all", "all"])
        #expect(await !h.script.staleRevoke)
        #expect(h.vault.empty)
    }

    @Test func signOutWithInvalidGrantPurgesWithoutPendingRetry() async throws {
        let h = Harness(), clock = LoginClock()
        let s = h.actor(now: clock.now)
        try await h.login(s)
        clock.advance(3_650)
        await h.script.configure(invalid: true)
        #expect(try await s.signOut(.current))
        #expect(await h.script.grants == 2)
        #expect(await h.script.revokes == 0)
        #expect(h.vault.empty)
        #expect(await h.wasPurged())
    }

    /// A refresh on its way when you sign out everywhere can find the session already ended. Nothing is left to send
    /// the sign-out of every session with, so it isn't reported as heard: only this iPhone's sign-out holds.
    @Test func aSignOutEverywhereThatARefreshEndedFirstIsNotReportedAsHeard() async throws {
        let h = Harness(), clock = LoginClock()
        let s = h.actor(now: clock.now)
        try await h.login(s)
        clock.advance(3_650)
        await h.script.configure(invalid: true)
        await h.script.holdGrants(true)
        let refreshing = Task { try await s.access() }
        try await waitUntil { await h.script.waitingGrants == 1 }
        let signingOut = Task { try await s.signOutOutcome(.all) }
        // The sign-out has begun, and waits for the refresh on its way.
        try await waitUntil {
            do { _ = try await s.restore(); return false } catch { return true }
        }
        await h.script.releaseGrants()
        _ = try? await refreshing.value
        #expect(try await signingOut.value == .refused)
        #expect(await h.script.revokes == 0)
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == 0)
    }

    @Test(arguments: [false, true])
    func revokeSuccessDoesNotRequireAResponseBody(_ empty: Bool) async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.setRevokeReplies([200], emptyBody: empty)
        #expect(try await s.signOut(.current))
        #expect(h.vault.empty)
    }

    @Test(arguments: [400, 403, 404])
    func permanentlyRefusedRevokeIsNotRetriedOnLaunch(_ status: Int) async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.setRevokeReplies([status])
        #expect(try await s.signOutOutcome(.current) == .refused)
        #expect(h.vault.empty)
        #expect(await h.wasPurged())
    }

    @Test(arguments: [401, 408, 429, 503])
    func onlyTransientFailuresKeepTheRotatedCredential(_ status: Int) async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.setRevokeReplies([401, status])
        // A second 401 is the server refusing; anything else is retried at the next launch.
        #expect(try await s.signOutOutcome(.all) == (status == 401 ? AuthSignOut.refused : .owed))
        #expect(await h.script.grants == 2)
        #expect(await h.script.revokes == 2)
        #expect(try await h.launch() == nil)
        #expect(await h.script.revokes == (status == 401 ? 2 : 3))
        #expect(h.vault.empty)
    }

    /// Offline at launch (Access board, Opening the app): the saved sign-in opens on the saved copy, unchecked, and the
    /// first refresh that reaches the server checks it, shared by the reads and the check that wait for it.
    @Test func offlineAtLaunchOpensOnTheSavedCopyAndChecksItOnceOnline() async throws {
        let h = Harness()
        try await h.login(h.actor())
        await h.script.setNetwork(false)
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { owner in owner.accountID == account ? h.savedMe(account) : nil })
        await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
        // Nothing is shown or read before the saved copy is asked for.
        await #expect(throws: AuthFailure.binding) { _ = try await h.list(relaunched) }
        #expect(await relaunched.restoreSaved()?.user.id == account)
        #expect(await relaunched.signIn()?.method == "GoogleOAuth")
        let told = Tally()
        await relaunched.whenChecked { told.add() }
        let grants = await h.script.grants, waits = await h.script.delays.count
        await #expect(throws: AuthFailure.unavailable) { _ = try await h.list(relaunched) }
        #expect(await h.script.grants == grants, "an offline refresh never reaches the provider")
        #expect(await h.script.delays.count == waits, "an offline read of the saved copy tries once and doesn't wait")
        await #expect(throws: AuthFailure.binding) { _ = try await h.list(relaunched, account: UUID().uuidString) }
        #expect(try h.vault.read()?.active != nil)

        #expect(told.count == 0, "nothing checked the sign-in while offline")
        await h.script.setNetwork(true)
        async let read = h.list(relaunched)
        let me = try await relaunched.verify()
        _ = try await read
        #expect(me.user.id == account)
        #expect(await h.script.grants == grants + 1, "the read and the check share one refresh")
        #expect(told.count == 1, "the app hears of the check once, whichever refresh made it")
        _ = try await relaunched.access()
        #expect(await h.script.grants == grants + 1)
        #expect(await !h.wasPurged())
    }

    /// The session ended elsewhere while the phone was offline: the first answer signs this iPhone out and erases the
    /// saved copy, as it would have at launch.
    @Test func aSavedSignInThatEndedElsewhereSignsOutOnceTheServerAnswers() async throws {
        let h = Harness()
        try await h.login(h.actor())
        await h.script.setNetwork(false)
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { _ in h.savedMe(account) })
        await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
        #expect(await relaunched.restoreSaved() != nil)
        await h.script.configure(invalid: true)
        await h.script.setNetwork(true)
        await #expect(throws: AuthFailure.invalidGrant) { _ = try await relaunched.verify() }
        #expect(try h.vault.read()?.active == nil)
        #expect(await h.wasPurged())
        await #expect(throws: AuthFailure.signedOut) { _ = try await relaunched.access() }
        await #expect(throws: AuthFailure.binding) { _ = try await h.list(relaunched) }
        #expect(await relaunched.restoreSaved() == nil)
    }

    /// Only this iPhone's own saved sign-in opens on a saved copy, and only one saved for the account it belongs to.
    @Test(arguments: [0, 1, 2]) func aSavedCopyNeedsTheSignInItWasSavedFor(case kind: Int) async throws {
        let h = Harness()
        try await h.login(h.actor())
        let account = h.script.account
        if kind == 2 { _ = try await h.actor().signOut(.current) }
        await h.script.setNetwork(false)
        let relaunched = h.actor(savedIdentity: { _ in kind == 0 ? nil : h.savedMe(kind == 1 ? UUID().uuidString : account) })
        _ = try? await relaunched.restore()
        #expect(await relaunched.restoreSaved() == nil)
        await #expect(throws: AuthFailure.signedOut) { _ = try await relaunched.verify() }
        await #expect(throws: AuthFailure.signedOut) { _ = try await relaunched.access() }
    }

    /// A refresh the provider turns down, other than for a used refresh token, is an answer and not an outage: neither a
    /// launch nor the check from the saved copy takes it for being offline, and the sign-in stays for Try again.
    @Test(arguments: [false, true], [GrantRefusal.client, .forbidden, .garbled])
    func aRefusedRefreshIsNotBeingOffline(fromSavedCopy: Bool, how: GrantRefusal) async throws {
        let h = Harness()
        try await h.login(h.actor())
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { _ in h.savedMe(account) })
        if fromSavedCopy {
            await h.script.setNetwork(false)
            await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
            #expect(await relaunched.restoreSaved() != nil)
            await h.script.setNetwork(true)
        }
        await h.script.refuseGrants(how)
        let grants = await h.script.grants, waits = await h.script.delays.count
        if fromSavedCopy {
            await #expect(throws: AuthFailure.refused) { _ = try await relaunched.verify() }
        } else {
            await #expect(throws: AuthFailure.refused) { _ = try await relaunched.restore() }
        }
        #expect(await h.script.grants == grants + 1, "an answer is not retried")
        #expect(await h.script.delays.count == waits)
        #expect(try h.vault.read()?.active != nil)
        #expect(await !h.wasPurged())
        if fromSavedCopy {
            // Turned down, the saved sign-in no longer opens anything, so nothing asks the provider again.
            await #expect(throws: AuthFailure.binding) { _ = try await h.list(relaunched) }
            await #expect(throws: AuthFailure.signedOut) { _ = try await relaunched.verify() }
            #expect(await h.script.grants == grants + 1)
        }
    }

    /// The refresh passed but who the sign-in belongs to couldn't be read: an answer about the sign-in, never being
    /// offline, at launch or from the saved copy. A 401 the server doesn't confirm as a revocation is one too.
    @Test(arguments: [false, true], [0, 1, 2])
    func anAccountReadThatFailsIsAnAnswerAboutTheSignIn(fromSavedCopy: Bool, kind: Int) async throws {
        let h = Harness()
        try await h.login(h.actor())
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { _ in h.savedMe(account) })
        if fromSavedCopy {
            await h.script.setNetwork(false)
            await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
            #expect(await relaunched.restoreSaved() != nil)
            await h.script.setNetwork(true)
        }
        switch kind {
        case 0: await h.script.failMe(.forbidden)
        case 1: await h.script.failMe(.garbled)
        default:
            await h.script.rejectMe()
            await h.script.configure(answers: ["ok"])
        }
        if fromSavedCopy {
            await #expect(throws: AuthFailure.refused) { _ = try await h.list(relaunched) }
        } else {
            await #expect(throws: AuthFailure.refused) { _ = try await relaunched.restore() }
        }
        #expect(try h.vault.read()?.active != nil)
        #expect(await !h.wasPurged())
    }

    /// A sign-in the server turned down, its refresh or who it belongs to, at launch or from the saved copy, is kept
    /// for Try again but opens nothing from the saved copy, after a relaunch without a connection too, until a check
    /// lets it in.
    @Test(arguments: [false, true], [false, true])
    func aRefusedSignInStaysOffTheSavedCopyUntilACheckLetsItIn(fromSavedCopy: Bool, accountRead: Bool) async throws {
        let h = Harness()
        try await h.login(h.actor())
        let account = h.script.account
        let saved: @Sendable (ChatCacheKey.Account) async -> CloudMeResponse? = { _ in h.savedMe(account) }
        let relaunched = h.actor(savedIdentity: saved)
        if fromSavedCopy {
            await h.script.setNetwork(false)
            await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
            #expect(await relaunched.restoreSaved() != nil)
            await h.script.setNetwork(true)
        }
        if accountRead { await h.script.failMe(.forbidden) } else { await h.script.refuseGrants(.forbidden) }
        if fromSavedCopy {
            await #expect(throws: AuthFailure.refused) { _ = try await relaunched.verify() }
        } else {
            await #expect(throws: AuthFailure.refused) { _ = try await relaunched.restore() }
        }
        #expect(try h.vault.read()?.active != nil)

        // Try again with no connection, at once or after a relaunch.
        await h.script.setNetwork(false)
        for retry in [relaunched, h.actor(savedIdentity: saved)] {
            await #expect(throws: AuthFailure.unavailable) { _ = try await retry.restore() }
            #expect(await retry.restoreSaved() == nil)
        }

        // Once a check lets it in, a launch with no connection opens on the saved copy again.
        await h.script.setNetwork(true)
        await h.script.refuseGrants(nil)
        await h.script.failMe(nil)
        #expect(try await h.actor(savedIdentity: saved).restore()?.user.id == account)
        await h.script.setNetwork(false)
        let offline = h.actor(savedIdentity: saved)
        await #expect(throws: AuthFailure.unavailable) { _ = try await offline.restore() }
        #expect(await offline.restoreSaved() != nil)
    }

    /// The Keychain couldn't keep the refusal: a Try again in the same run still opens nothing from the saved copy.
    @Test func aRefusalTheKeychainCouldNotKeepStillKeepsThisRunOffTheSavedCopy() async throws {
        let h = Harness()
        try await h.login(h.actor())
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { _ in h.savedMe(account) })
        await h.script.setNetwork(false)
        await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
        #expect(await relaunched.restoreSaved() != nil)
        await h.script.setNetwork(true)
        await h.script.refuseGrants(.forbidden)
        h.vault.failWrites(true)
        await #expect(throws: AuthFailure.refused) { _ = try await relaunched.verify() }
        h.vault.failWrites(false)
        #expect(try h.vault.read()?.active?.refused == nil)

        await h.script.setNetwork(false)
        await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
        #expect(await relaunched.restoreSaved() == nil)
    }

    /// A read that reaches the server checks the saved sign-in as the app's own check would: the app hears of it at
    /// once, and nothing asks the provider again.
    @Test(arguments: [false, true]) func aReadChecksTheSavedSignIn(refused: Bool) async throws {
        let h = Harness()
        try await h.login(h.actor())
        await h.script.setNetwork(false)
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { _ in h.savedMe(account) })
        await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
        #expect(await relaunched.restoreSaved() != nil)
        let told = Tally()
        await relaunched.whenChecked { told.add() }
        await h.script.setNetwork(true)
        if refused { await h.script.refuseGrants(.client) }
        let grants = await h.script.grants
        if refused {
            await #expect(throws: AuthFailure.refused) { _ = try await h.list(relaunched) }
            await #expect(throws: AuthFailure.signedOut) { _ = try await relaunched.verify() }
        } else {
            _ = try await h.list(relaunched)
            #expect(try await relaunched.verify().user.id == account)
        }
        #expect(told.count == 1)
        #expect(await h.script.grants == grants + 1)
    }

    /// The provider turning the refresh down at sign-out is an answer: signing out everywhere says the other devices
    /// weren't signed out, rather than promising it for later, and nothing is left to retry at the next launch.
    @Test func aRefusedRefreshAtSignOutIsRefusedNotOwed() async throws {
        let h = Harness(), clock = LoginClock()
        let s = h.actor(now: clock.now)
        try await h.login(s)
        clock.advance(3_650)
        await h.script.refuseGrants(.client)
        #expect(try await s.signOutOutcome(.all) == .refused)
        #expect(h.vault.empty)
        #expect(await h.wasPurged())
    }

    /// Signing out from the saved copy works offline: this iPhone signs out at once and the server hears it later.
    @Test func signingOutFromTheSavedCopyWorksOffline() async throws {
        let h = Harness()
        try await h.login(h.actor())
        await h.script.setNetwork(false)
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { _ in h.savedMe(account) })
        _ = try? await relaunched.restore()
        #expect(await relaunched.restoreSaved() != nil)
        #expect(try await relaunched.signOutOutcome(.current) == .owed)
        #expect(try h.vault.read()?.active == nil)
        #expect(try h.vault.read()?.pending.count == 1)
        #expect(await h.wasPurged())
        await #expect(throws: AuthFailure.signedOut) { _ = try await relaunched.verify() }
    }

    /// A sign-out the server hasn't heard yet is for a session already gone from this iPhone. It doesn't keep the next
    /// sign-in from opening on its saved copy offline, and it is sent as soon as that sign-in is checked online.
    @Test func anOwedSignOutLeavesTheNextSignInItsSavedCopyAndIsSentOnceOnline() async throws {
        let h = Harness(), s = h.actor()
        try await h.login(s)
        await h.script.configure(offline: true)
        #expect(try await s.signOutOutcome(.current) == .owed)
        await h.script.owe(h.script.rotation)
        await h.script.configure()
        try await h.login(s)
        await h.script.setNetwork(false)
        let account = h.script.account
        let relaunched = h.actor(savedIdentity: { owner in owner.accountID == account ? h.savedMe(account) : nil })
        await #expect(throws: AuthFailure.unavailable) { _ = try await relaunched.restore() }
        await relaunched.owedSignOutsSent()
        #expect(await relaunched.restoreSaved()?.user.id == account)
        #expect(try h.vault.read()?.pending.count == 1, "still owed while offline")
        let revokes = await h.script.revokes
        await h.script.setNetwork(true)
        #expect(try await relaunched.verify().user.id == account)
        await relaunched.owedSignOutsSent()
        #expect(await h.script.revokes == revokes + 1)
        #expect(await h.script.revokeScopes.last == "current")
        #expect(try h.vault.read()?.pending.isEmpty == true)
        #expect(try h.vault.read()?.active != nil)
    }

    /// Opened on the saved copy, the first read that reaches the server sends the owed sign-out of every session of the
    /// person signed in here before it checks the sign-in, as the launch would have, and the check after the read doesn't
    /// send it again: landing after either, it would end the sign-in just checked.
    @Test func aReadOfTheSavedCopySendsTheOwedSignOutBeforeItChecksTheSignIn() async throws {
        let h = Harness()
        let relaunched = try await h.openOnTheSavedCopyOwingSignOutEverywhere()
        let revokes = await h.script.revokes, grants = await h.script.grants
        await h.script.holdRevokes(true)
        let read = Task { try await h.list(relaunched) }
        try await waitUntil { await h.script.waitingRevokes == 1 }
        #expect(await h.script.grants == grants + 1, "only the owed sign-out's token was refreshed so far")
        await h.script.holdRevokes(false)
        await h.script.releaseRevokes()
        _ = try await read.value
        #expect(await h.script.revokes == revokes + 1)
        #expect(await h.script.revokeScopes.last == "all")
        _ = try await relaunched.verify()
        await relaunched.owedSignOutsSent()
        #expect(await h.script.revokes == revokes + 1, "the check after the read didn't send it again")
        #expect(try h.vault.read()?.pending.isEmpty == true)
    }

    /// Checking the sign-in the saved copy opened on, the same holds: wherever a read fails, the check passes only once
    /// the owed sign-out of every session had its try, and never sends it after.
    @Test(arguments: 0..<16) func noFailedReadLetsACheckGoBeforeTheSignOutItWaitsFor(failing read: Int) async throws {
        let h = Harness()
        let relaunched = try await h.openOnTheSavedCopyOwingSignOutEverywhere()
        let revokes = await h.script.revokes
        h.vault.failRead(after: read)
        let checked = (try? await relaunched.verify()) != nil
        let first = await h.script.revokes - revokes
        await relaunched.owedSignOutsSent()
        if checked {
            #expect(first == 1, "the sign-out went before the sign-in was checked")
            #expect(await h.script.revokes - revokes == first, "nothing went after it")
        }
        if read == 15 { #expect(h.vault.failedReads == 0, "the reads tried cover the whole check") }
    }

    /// A renewal the Keychain can't keep has still replaced the one before it: the next renewal, or a sign-out, goes
    /// with the new one.
    @Test(arguments: [false, true]) func aRenewalTheKeychainCouldNotKeepIsNotLost(signingOut: Bool) async throws {
        let h = Harness(), clock = LoginClock()
        let session = h.actor(now: { clock.now() })
        try await h.login(session)
        clock.advance(7200)
        h.vault.failWrites(true)
        await #expect(throws: AuthFailure.storage) { _ = try await h.list(session) }
        h.vault.failWrites(false)
        if signingOut {
            #expect(try await session.signOutOutcome(.current) == .revoked)
            #expect(await !h.script.staleRevoke)
        } else {
            _ = try await h.list(session)
            let rotation = await h.script.rotation
            #expect(try h.vault.read()?.active?.refresh == rotation)
        }
        #expect(await h.script.grants == 3)
    }

    /// Signing out renews a sign-in opened on the saved copy itself. A check started beside it, or one that was still
    /// waiting for an owed sign-out, never renews it too.
    @Test(arguments: [false, true]) func aCheckNeverRenewsASignInBeingSignedOut(waiting: Bool) async throws {
        let h = Harness()
        let session = try await h.openOnTheSavedCopyOwingSignOutEverywhere()
        await h.script.holdRevokes(true, scope: "all")
        var check = Task { try await session.verify() }
        try await waitUntil { await h.script.waitingRevokes == 1 }
        let grants = await h.script.grants
        await h.script.holdGrants(true)
        let leaving = Task { try await session.signOutOutcome(.current) }
        try await waitUntil { await h.script.waitingGrants == 1 }
        await h.script.holdRevokes(false)
        await h.script.releaseRevokes()
        if !waiting {
            _ = await check.result
            check = Task { try await session.verify() }
        }
        try await Task.sleep(for: .milliseconds(50))
        #expect(await h.script.waitingGrants == 1)
        await h.script.holdGrants(false)
        await h.script.releaseGrants()
        #expect(try await leaving.value == .revoked)
        await #expect(throws: AuthFailure.signedOut) { _ = try await check.value }
        #expect(await h.script.grants == grants + 1)
        #expect(try h.vault.read()?.active == nil)
    }

    /// The provider can ask a renewal to wait many minutes. Signing out ends that wait.
    @Test(.timeLimit(.minutes(1))) func signingOutDoesNotWaitOutARenewalsRetryAfter() async throws {
        let h = Harness(), clock = LoginClock(), waits = Tally()
        let session = h.actor(now: { clock.now() }, sleep: { _ in
            waits.add()
            try await Task.sleep(for: .seconds(600))
        })
        try await h.login(session)
        clock.advance(7200)
        await h.script.setLimit(1)
        let read = Task { try await h.list(session) }
        try await waitUntil { waits.count == 1 }
        #expect(try await session.signOutOutcome(.current) == .revoked)
        await #expect(throws: AuthFailure.signedOut) { _ = try await read.value }
    }
}

private final class DeviceStorage: DeviceKeyStorage, @unchecked Sendable {
    let removalDirectory = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    deinit { try? FileManager.default.removeItem(at: removalDirectory) }

    private let lock = NSLock()
    private var value: Data?
    private var blocked = false
    var empty: Bool { lock.withLock { value == nil } }
    func block(_ flag: Bool) { lock.withLock { blocked = flag } }
    func load() throws -> Data {
        try lock.withLock {
            guard !blocked, let value else { throw AuthFailure.storage }
            return value
        }
    }
    func save(_ data: Data?) throws {
        try lock.withLock {
            guard !blocked else { throw AuthFailure.storage }
            value = data
        }
    }
}

struct DeviceKeyTests {
    @Test func followsBoundSignInOnly() async throws {
        let h = Harness(), storage = DeviceStorage()
        let keys = DeviceKeyStore(storage: storage)
        let first = h.actor(keys: keys)
        try await h.login(first)
        let signer = try await first.deviceSigner(for: first.access())
        let message = Data(UUID().uuidString.utf8)
        let signature = try await signer.sign(message)
        let key = try Curve25519.Signing.PublicKey(rawRepresentation: signer.publicKey)
        let verified = key.isValidSignature(signature, for: message)
        #expect(verified)
        #expect(Mirror(reflecting: signer).children.isEmpty)
        #expect(Mirror(reflecting: keys).children.isEmpty)
        let hidden = String(reflecting: signer) == String(describing: signer) && signer.description == "<private>"
        #expect(hidden)
        _ = try await first.afterUnauthorized(first.access())
        let restarted = h.actor(keys: keys)
        _ = try await restarted.restore()
        let again = try await restarted.deviceSigner(for: restarted.access())
        let same = again.publicKey == signer.publicKey
        #expect(same)
        // Two valid signatures of one key can differ.
        let stillVerified = try await key.isValidSignature(again.sign(message), for: message)
        #expect(stillVerified)
        _ = try await restarted.signOut(.current)
        #expect(storage.empty)
        try await h.login(restarted)
        let different = try await restarted.deviceSigner(for: restarted.access()).publicKey != signer.publicKey
        #expect(different)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await signer.sign(message) }
        _ = try await restarted.signOut(.all)
        #expect(storage.empty)
    }

    @Test func signOutFencesSigningBeforeRevokeReturns() async throws {
        let h = Harness(), storage = DeviceStorage()
        let session = h.actor(keys: DeviceKeyStore(storage: storage))
        try await h.login(session)
        let signer = try await session.deviceSigner(for: session.access())
        await h.script.holdRevokes(true)
        let ending = Task { try await session.signOut(.current) }
        while await h.script.waitingRevokes == 0 { await Task.yield() }
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await signer.sign(Data()) }
        await h.script.releaseRevokes()
        _ = try await ending.value
        #expect(storage.empty)
    }

    @Test func corruptOrForeignBinding() throws {
        let storage = DeviceStorage(), keys = DeviceKeyStore(storage: storage)
        var bound = BoundRefresh(account: .init(environment: "alpha", accountID: UUID().uuidString),
                                 sub: UUID().uuidString, sid: UUID().uuidString, refresh: UUID().uuidString)
        bound.deviceBinding = try keys.create(for: bound)
        var other = BoundRefresh(account: .init(environment: "alpha", accountID: UUID().uuidString),
                                 sub: bound.sub, sid: bound.sid, refresh: bound.refresh)
        other.deviceBinding = bound.deviceBinding
        #expect(throws: DeviceKeyError.unavailable) { _ = try keys.sign(Data(), for: other) }
        try storage.save(Data())
        #expect(throws: DeviceKeyError.unavailable) { _ = try keys.sign(Data(), for: bound) }
    }

    @Test func disabledOrUnbound() async throws {
        let h = Harness(), session = h.actor()
        try await h.login(session)
        let issued = try await session.access()
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        let storage = DeviceStorage()
        let restored = h.actor(keys: DeviceKeyStore(storage: storage))
        _ = try await restored.restore()
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await restored.deviceSigner(for: issued) }
        #expect(storage.empty)
    }

    @Test func failsClosed() async throws {
        let h = Harness(), storage = DeviceStorage()
        let session = h.actor(keys: DeviceKeyStore(storage: storage))
        storage.block(true)
        try await h.login(session)
        let issued = try await session.access()
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        storage.block(false)
        let signer = try await session.deviceSigner(for: issued)
        #expect(await signer.current())
        #expect(await h.script.grants == 1)
        #expect(await h.script.revokes == 0)
        storage.block(true)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await signer.sign(Data()) }
        storage.block(false)
        try storage.save(Data(repeating: 0, count: 32))
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await signer.sign(Data()) }
        storage.block(true)
        await #expect(throws: AuthFailure.storage) { _ = try await session.signOut(.current) }
        storage.block(false)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
    }
}

private final class AuthTrace: AuthVault, RelayPrivate, @unchecked Sendable {
    enum Event: Equatable, RelayPrivate {
        case request(URL?, String?, [String: String], [String: String]?, URLRequest.CachePolicy, TimeInterval)
        case write(Data?)

        static func expected(_ url: String, bearer: String? = nil, body: [String: String]? = nil) -> Self {
            var headers = ["accept": "application/json", "x-zeros-client": "ios/alpha/1.2.3"]
            if body != nil { headers["content-type"] = "application/json" }
            if let bearer {
                headers["authorization"] = "Bearer " + bearer
                headers["x-zeros-team-sharing"] = "1"
                headers["x-zeros-client-features"] = "workspace-title-code-points"
            }
            return .request(URL(string: url), body == nil ? "GET" : "POST", headers, body, .reloadIgnoringLocalCacheData, 20)
        }
    }

    private let lock = NSLock()
    private let vault = TestVault()
    private var trace: [Event] = []
    var events: [Event] { lock.withLock { trace } }

    func record(_ request: URLRequest) throws {
        var headers: [String: String] = [:]
        for (key, value) in request.allHTTPHeaderFields ?? [:] { headers[key.lowercased()] = value }
        var body: [String: String]?
        if let data = request.httpBody {
            guard let fields = try? JSONDecoder().decode([String: String].self, from: data) else { throw AuthFailure.storage }
            body = fields
        }
        lock.withLock {
            trace.append(.request(request.url, request.httpMethod, headers, body, request.cachePolicy, request.timeoutInterval))
        }
    }

    func read() throws -> AuthRecord? { try vault.read() }
    func write(_ value: AuthRecord?) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try value.map { try encoder.encode($0) }
        lock.withLock { trace.append(.write(data)) }
        try vault.write(value)
    }
}

extension DeviceKeyTests {
    @Test func disabledSignInKeepsCloudRecordAndWriteOrder() async throws {
        let h = Harness(), trace = AuthTrace(), now = Date()
        let session = AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: h.script.client),
                                  vault: trace, cache: h.cache, send: { request in
            try trace.record(request)
            return try await h.script.send(request)
        }, now: { now }, sleep: { _ in })
        let start = try await session.begin(), code = UUID().uuidString
        let items = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems
        guard let challenge = items?.first(where: { $0.name == "code_challenge" })?.value else { throw AuthFailure.callback }
        _ = try await session.complete(h.callback(start, fields: "code=" + code))
        guard case .request(_, _, _, let body, _, _) = trace.events.first,
              let verifier = body?["code_verifier"],
              Data(SHA256.hash(data: Data(verifier.utf8))).urlSafe == challenge else { throw AuthFailure.callback }
        let first = await h.script.rotation, access = await h.script.lastAccess
        _ = try await session.afterUnauthorized(session.access())
        let second = await h.script.rotation, renewed = await h.script.lastAccess
        _ = try await session.signOut(.current)

        struct Legacy: Encodable, RelayPrivate {
            let account: ChatCacheKey.Account
            let sub, sid, refresh: String
            let method: String
            let since: Date
        }
        struct Envelope: Encodable, RelayPrivate {
            let active: Legacy?
            let pending: [PendingRevoke] = []
            let cleanup: Set<ChatCacheKey.Account>
        }
        let account = ChatCacheKey.Account(environment: "alpha", accountID: h.script.account)
        func saved(_ refresh: String?) throws -> AuthTrace.Event {
            let active = refresh.map { Legacy(account: account, sub: h.script.subject, sid: h.script.sid,
                                               refresh: $0, method: "GoogleOAuth", since: now) }
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            return .write(try encoder.encode(Envelope(active: active, cleanup: active == nil ? [account] : [])))
        }
        let auth = "https://api.workos.com/user_management/authenticate"
        let expected: [AuthTrace.Event] = [
            .expected(auth, body: ["grant_type": "authorization_code", "code": code,
                                   "code_verifier": verifier, "client_id": h.script.client]),
            .expected("https://api-alpha.zeros.build/v1/me", bearer: access),
            try saved(first),
            .expected(auth, body: ["grant_type": "refresh_token", "refresh_token": first, "client_id": h.script.client]),
            try saved(second),
            .expected("https://api-alpha.zeros.build/auth/ios-revoke", bearer: renewed, body: ["scope": "current"]),
            try saved(nil), .write(nil),
        ]
        let matches = trace.events == expected
        #expect(matches)
    }
}

extension DeviceKeyTests {
    @Test(arguments: [true, false])
    func retriesRemovalWithoutAnotherRevoke(restart: Bool) async throws {
        let h = Harness(), storage = DeviceStorage()
        let keys = DeviceKeyStore(storage: storage)
        let session = h.actor(keys: keys)
        try await h.login(session)
        let signer = try await session.deviceSigner(for: session.access())
        storage.block(true)
        await #expect(throws: AuthFailure.storage) { _ = try await session.signOut(.current) }
        let pending = try h.vault.read()?.cleanup.isEmpty == false
        #expect(pending)
        #expect(!storage.empty)
        #expect(await !signer.current())
        let retry = restart ? h.actor(keys: keys) : session
        func finish() async throws {
            if restart { _ = try await retry.restore() }
            else { _ = try await retry.signOut(.current) }
        }
        await #expect(throws: AuthFailure.storage) { try await finish() }
        storage.block(false)
        let remains = try Curve25519.Signing.PrivateKey(rawRepresentation: storage.load()).publicKey.rawRepresentation == signer.publicKey
        #expect(remains)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await signer.sign(Data()) }
        try await finish()
        #expect(storage.empty)
        #expect(h.vault.empty)
        #expect(await h.script.revokes == 1)
        #expect(await h.script.grants == 1)
        #expect(await !signer.current())
    }

    @Test func traceDetectsSamePathAndSameSlotSubstitutions() throws {
        let a = AuthTrace(), b = AuthTrace()
        var request = URLRequest(url: URL(string: "https://example.invalid/")!)
        request.httpMethod = "POST"
        request.httpBody = try JSONEncoder().encode(["scope": "current"])
        try a.record(request)
        request.httpBody = try JSONEncoder().encode(["scope": "all"])
        try b.record(request)
        let distinctRequests = a.events != b.events
        #expect(distinctRequests)
        try a.write(AuthRecord())
        var record = AuthRecord()
        record.cleanup.insert(.init(environment: "alpha", accountID: UUID().uuidString))
        try b.write(record)
        let distinctWrites = a.events.last != b.events.last
        #expect(distinctWrites)
    }
}

extension DeviceKeyTests {
    @Test func signOutStopsQueuedRecords() async throws {
        let h = Harness(), storage = DeviceStorage()
        let session = h.actor(keys: DeviceKeyStore(storage: storage))
        try await h.login(session)
        let signer = try await session.deviceSigner(for: session.access())
        let noise = RelaySession(binding: Data(count: 32), send: .init(size: .bits256), receive: .init(size: .bits256))
        let stream = RelayStream(id: .init(stream: 1, generation: 1), session: noise)
        try stream.admit()
        let grant = try RelayGrant(RelayObject(field: ["grantEpoch": 1, "repositories": ["one": ["read"]]]))
        let connection = RelayConnection(stream: stream, signer: signer, host: Data(count: 32), transcript: Data(),
                                         grant: grant, clock: .system)
        try await connection.queue(relayFrame(Data(#"{"type":"read"}"#.utf8)))
        _ = try await session.signOut(.current)
        await #expect(throws: RelayError.invalid) { _ = try await connection.next() }
        #expect(!connection.active)
    }
}

extension DeviceKeyTests {
    @Test(arguments: [true, false])
    func removesOrphanAfterInterruptedSignOut(restart: Bool) async throws {
        let h = Harness(), storage = DeviceStorage()
        let keys = DeviceKeyStore(storage: storage)
        let session = h.actor(keys: keys)
        try await h.login(session)
        let signer = try await session.deviceSigner(for: session.access())
        storage.block(true)
        h.vault.interruptNextWrite()
        await #expect(throws: AuthFailure.storage) { _ = try await session.signOut(.current) }
        #expect(h.vault.empty)
        #expect(!storage.empty)
        storage.block(false)
        if restart {
            let restored = try await h.actor(keys: keys).restore()
            #expect(restored == nil)
        } else {
            _ = try await session.signOut(.current)
        }
        #expect(storage.empty)
        #expect(h.vault.empty)
        #expect(await !signer.current())
        #expect(await h.script.grants == 1)
        #expect(await h.script.revokes == 1)
    }
}

extension DeviceKeyTests {
    @Test(arguments: [true, false])
    func offlineSignOutStaysLocalWhenBothStoresAreBlocked(restart: Bool) async throws {
        let h = Harness(), storage = DeviceStorage()
        let keys = DeviceKeyStore(storage: storage)
        let session = h.actor(keys: keys)
        try await h.login(session)
        let issued = try await session.access()
        let signer = try await session.deviceSigner(for: issued)
        await h.script.setNetwork(false)
        h.vault.failWrites(true)
        storage.block(true)
        await #expect(throws: AuthFailure.storage) { _ = try await session.signOut(.current) }
        #expect(!storage.empty)
        #expect(!h.vault.empty)
        #expect(await !signer.current())
        let attempts = await h.script.refused
        #expect(attempts > 0)

        storage.block(false)
        h.vault.failWrites(false)
        await h.script.setNetwork(true)
        let held = try Curve25519.Signing.PrivateKey(rawRepresentation: storage.load()).publicKey.rawRepresentation == signer.publicKey
        #expect(held)
        let retry = restart ? h.actor(keys: DeviceKeyStore(storage: storage)) : session
        if restart {
            let restored = try await retry.restore()
            #expect(restored == nil)
        } else {
            _ = try await retry.signOut(.current)
        }
        await retry.owedSignOutsSent()
        let available = (try? await retry.deviceSigner(for: issued)) != nil
        #expect(!available)
        #expect(storage.empty)
        #expect(h.vault.empty)
        #expect(await h.script.revokes == 0)
        #expect(await h.script.grants == 1)
        #expect(await h.script.refused == attempts)
        try #require(h.vault.empty)
        try await h.login(retry)
        let fresh = try await retry.deviceSigner(for: retry.access())
        let replaced = fresh.publicKey != signer.publicKey
        #expect(replaced)
        let reopened = h.actor(keys: keys)
        _ = try await reopened.restore()
        let retained = try await reopened.deviceSigner(for: reopened.access()).publicKey == fresh.publicKey
        #expect(retained)
        #expect(await !signer.current())
    }

    @Test func lateDeviceCleanupCannotEndAnotherSignIn() async throws {
        let h = Harness(), storage = DeviceStorage()
        let keys = DeviceKeyStore(storage: storage)
        let ending = h.actor(keys: keys)
        try await h.login(ending)
        await h.script.setNetwork(false)
        storage.block(true)
        h.vault.failWrites(true)
        await #expect(throws: AuthFailure.storage) { _ = try await ending.signOut(.current) }
        let next = h.actor(keys: DeviceKeyStore(storage: storage), savedIdentity: { _ in h.savedMe(h.script.account) })
        let cached = await next.restoreSaved()
        #expect(cached == nil)
        await #expect(throws: AuthFailure.storage) { _ = try await next.restore() }
        h.vault.failWrites(false)
        await #expect(throws: AuthFailure.storage) { _ = try await next.restore() }
        storage.block(false)
        await h.script.setNetwork(true)
        let restored = try await next.restore()
        try #require(restored == nil)
        try await h.login(next)
        let signer = try await next.deviceSigner(for: next.access())
        _ = try await ending.signOut(.current)
        #expect(await signer.current())
        #expect(await h.script.revokes == 0)
        #expect(await h.script.grants == 2)
    }
}

private extension AuthTrace {
    var routes: [String] {
        events.compactMap { event in
            guard case .request(let url, _, _, _, _, _) = event else { return nil }
            return url?.path
        }
    }
}

private final class EnrollmentStorage: DeviceKeyStorage, RelayPrivate, @unchecked Sendable {
    private let storage = DeviceStorage()
    let creations = Tally()
    var removalDirectory: URL { storage.removalDirectory }
    var empty: Bool { storage.empty }
    func block(_ value: Bool) { storage.block(value) }
    func load() throws -> Data { try storage.load() }
    func save(_ data: Data?) throws {
        if data != nil { creations.add() }
        try storage.save(data)
    }
}

struct DeviceEnrollmentTests {
    // The sorted bytes of a sign-in without enrollment. Only the script supplies session values.
    private func legacy(_ h: Harness) async -> Data {
        let refresh = await h.script.rotation
        return Data(#"{"active":{"account":{"accountID":"\#(h.script.account)","environment":"alpha"},"method":"GoogleOAuth","refresh":"\#(refresh)","sid":"\#(h.script.sid)","since":700000000,"sub":"\#(h.script.subject)"},"cleanup":[],"pending":[]}"#.utf8)
    }

    @Test func signInWithoutEnrollmentStillWritesTheLegacyBytes() async throws {
        let h = Harness(), trace = AuthTrace()
        let session = AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: h.script.client),
                                  vault: trace, cache: h.cache, send: h.script.send,
                                  now: { Date(timeIntervalSinceReferenceDate: 700_000_000) }, sleep: { _ in })
        try await h.login(session)
        let same = await trace.events == [.write(legacy(h))]
        #expect(same)
        let access = try await session.access()
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: access) }
        #expect(trace.events.count == 1)
    }

    private func otherAccess() async throws -> AuthAccess {
        let other = Harness(), checked = other.actor()
        try await other.login(checked)
        return try await checked.access()
    }

    private func existing(_ h: Harness, _ store: EnrollmentStorage, clock: LoginClock = LoginClock()) async throws -> AuthSession {
        try h.vault.write(JSONDecoder().decode(AuthRecord.self, from: await legacy(h)))
        return h.actor(keys: DeviceKeyStore(storage: store), now: clock.now, savedIdentity: { _ in h.savedMe(h.script.account) })
    }

    @Test(arguments: [false, true])
    func checkedLegacySignInEnrollsOnlyOnFirstNeed(offline: Bool) async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        if offline {
            await h.script.setNetwork(false)
            await #expect(throws: AuthFailure.self) { _ = try await session.restore() }
            let cached = await session.restoreSaved()
            #expect(cached != nil)
            let stale = try await otherAccess()
            await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: stale) }
            #expect(storage.creations.count == 0)
            await h.script.setNetwork(true)
            _ = try await session.verify()
        } else {
            _ = try await session.restore()
        }
        await session.owedSignOutsSent()
        let access = try await session.afterUnauthorized(session.access())
        _ = try await h.list(session)
        #expect(storage.creations.count == 0)
        guard var record = try h.vault.read(), var previous = record.active else { throw AuthFailure.storage }
        let owed = BoundRefresh(account: previous.account, sub: UUID().uuidString, sid: UUID().uuidString, refresh: UUID().uuidString)
        record.pending.append(PendingRevoke(bound: owed, scope: .current))
        try h.vault.write(record)
        let grants = await h.script.grants
        let signers = try await withThrowingTaskGroup(of: DeviceSigner.self) { group in
            for _ in 0..<10 { group.addTask { try await session.deviceSigner(for: access) } }
            var results = [DeviceSigner]()
            for try await signer in group { results.append(signer) }
            return results
        }
        let same = signers.count == 10 && signers.allSatisfy { $0.publicKey == signers.first?.publicKey }
        #expect(same)
        #expect(storage.creations.count == 1)
        guard let after = try h.vault.read(), let pin = after.active?.deviceBinding else { throw AuthFailure.storage }
        previous.deviceBinding = pin
        record.active = previous
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let preserved = try encoder.encode(record) == encoder.encode(after)
        #expect(preserved)
        #expect(await h.script.grants == grants)
        #expect(await h.script.revokes == 0)
    }

    @Test func optionalFailureStillOpensCloudAndRetriesLocally() async throws {
        let h = Harness(), storage = EnrollmentStorage(), trace = AuthTrace()
        storage.block(true)
        let session = AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: h.script.client),
                                  vault: h.vault, cache: h.cache, send: { request in
            try trace.record(request)
            return try await h.script.send(request)
        }, now: Date.init, sleep: { _ in }, keys: DeviceKeyStore(storage: storage))
        try await h.login(session)
        let access = try await session.access()
        let list = try await h.list(session)
        let valid = try JSONDecoder().decode(CloudJSONValue.self, from: list) == ["workspaces": []]
        #expect(valid)
        let missing = try h.vault.read()?.active?.deviceBinding == nil
        #expect(missing)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: access) }
        storage.block(false)
        let signer = try await session.deviceSigner(for: access)
        #expect(await signer.current())
        #expect(trace.routes == ["/user_management/authenticate", "/v1/me", "/v1/cloud-v2/workspaces"])
        _ = try await session.signOut(.current)
        #expect(storage.empty)
        try await h.login(session)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: access) }
        let different = try await session.deviceSigner(for: session.access()).publicKey != signer.publicKey
        #expect(different)
    }

    @Test(arguments: [true, false])
    func failedMarkCannotPublishOrReuseTheUnmarkedKey(restart: Bool) async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        let access = try await session.access()
        h.vault.failWrites(true)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: access) }
        #expect(storage.creations.count == 1)
        let first = try storage.load()
        _ = try await h.list(session)
        h.vault.failWrites(false)
        let next = restart ? h.actor(keys: .init(storage: storage)) : session
        if restart { _ = try await next.restore(); await next.owedSignOutsSent() }
        #expect(storage.creations.count == 1)
        let signer = try await next.deviceSigner(for: next.access())
        let replaced = try storage.load() != first
        #expect(replaced)
        #expect(storage.creations.count == 2)
        #expect(await signer.current())
        _ = try await next.signOut(.current)
        #expect(storage.empty)
    }
}

extension DeviceEnrollmentTests {
    @Test func enrollmentWaitsForRenewalAndStopsAsSignOutStarts() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        let old = try await session.access()
        await h.script.holdGrants(true)
        let renewal = Task { try await session.afterUnauthorized(old) }
        try await waitUntil { await h.script.waitingGrants == 1 }
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: old) }
        await h.script.releaseGrants()
        let fresh = try await renewal.value
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: old) }
        #expect(storage.creations.count == 0)
        let signer = try await session.deviceSigner(for: fresh)
        await h.script.holdRevokes(true)
        let ending = Task { try await session.signOut(.current) }
        try await waitUntil { await h.script.waitingRevokes == 1 }
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: fresh) }
        #expect(await !signer.current())
        await h.script.releaseRevokes()
        _ = try await ending.value
        #expect(storage.empty)
    }

    @Test func noEnrollmentAgainstChangedOrIncompleteRecords() async throws {
        let h = Harness(), storage = EnrollmentStorage(), clock = LoginClock()
        let session = try await existing(h, storage, clock: clock)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        let issued = try await session.access()
        guard let saved = try h.vault.read(), let bound = saved.active else { throw AuthFailure.storage }
        for change in 0..<6 {
            var record = saved
            switch change {
            case 0: record.cleanup.insert(bound.account)
            case 1: record.active?.refused = true
            case 2: record.active?.refresh = UUID().uuidString
            case 3: record.active = BoundRefresh(account: bound.account, sub: bound.sub, sid: UUID().uuidString, refresh: bound.refresh)
            case 4: record.active = BoundRefresh(account: .init(environment: "alpha", accountID: UUID().uuidString),
                                                 sub: bound.sub, sid: bound.sid, refresh: bound.refresh)
            default: record.active?.deviceBinding = Data(count: 32)
            }
            try h.vault.write(record)
            await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        }
        try h.vault.write(saved)
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return (try? await session.deviceSigner(for: issued)) == nil
        }
        #expect(await cancelled.value)
        clock.advance(3601)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        #expect(storage.creations.count == 0)
    }

    @Test func knownKeyIsNeverReplacedWhileUnavailableOrDamaged() async throws {
        let h = Harness(), storage = EnrollmentStorage(), clock = LoginClock()
        let session = h.actor(keys: .init(storage: storage), now: clock.now)
        try await h.login(session)
        let issued = try await session.access()
        let signer = try await session.deviceSigner(for: issued)
        storage.block(true)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        storage.block(false)
        try storage.save(Data())
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        #expect(storage.creations.count == 2)
        #expect(await !signer.current())
    }

    @Test func renewalWindowAndUncommittedRotationStopSigning() async throws {
        let h = Harness(), storage = EnrollmentStorage(), clock = LoginClock()
        let session = h.actor(keys: .init(storage: storage), now: clock.now)
        try await h.login(session)
        let issued = try await session.access()
        let signer = try await session.deviceSigner(for: issued)
        clock.advance(3570)
        #expect(await !signer.current())
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        h.vault.failWrites(true)
        await #expect(throws: AuthFailure.storage) { _ = try await session.afterUnauthorized(issued) }
        #expect(await !signer.current())
        #expect(storage.creations.count == 1)
    }

    @Test func aFailedAuthSaveStillRejectsLogin() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = h.actor(keys: .init(storage: storage))
        h.vault.failWrites(true)
        await #expect(throws: AuthFailure.binding) { try await h.login(session) }
        #expect(storage.empty)
        #expect(h.vault.empty)
        #expect(await h.script.revokes == 1)
    }
}

extension DeviceEnrollmentTests {
    @Test func noEnrollmentWhileRetryingAnOwedSignOut() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        guard var record = try h.vault.read(), let active = record.active else { throw AuthFailure.storage }
        let owed = BoundRefresh(account: active.account, sub: active.sub, sid: UUID().uuidString, refresh: UUID().uuidString)
        await h.script.owe(owed.refresh)
        record.pending.append(PendingRevoke(bound: owed, scope: .current))
        try h.vault.write(record)
        await h.script.holdGrants(true)
        _ = try await session.verify()
        try await waitUntil { await h.script.waitingGrants == 1 }
        let issued = try await session.access()
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        #expect(storage.creations.count == 0)
        await h.script.releaseGrants()
        await session.owedSignOutsSent()
        _ = try await session.deviceSigner(for: issued)
        #expect(storage.creations.count == 1)
    }

    @Test func revocationStopsSigningWithoutAnotherRequest() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: h.script.client),
                                  vault: h.vault, cache: h.cache, send: { request in
            if let url = request.url, url.path == "/v1/cloud-v2/workspaces" {
                let response = try #require(HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: nil))
                return (Data(#"{"error":{"code":"session_revoked"}}"#.utf8), response)
            }
            return try await h.script.send(request)
        }, now: Date.init, sleep: { _ in }, keys: .init(storage: storage))
        try await h.login(session)
        let issued = try await session.access()
        let signer = try await session.deviceSigner(for: issued)
        do { _ = try await h.list(session); Issue.record("Expected refusal") }
        catch is AuthHTTPError {}
        #expect(await !signer.current())
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        #expect(await h.script.grants == 1)
        #expect(await h.script.revokes == 0)
    }

    @Test func interruptedEnrollmentCannotReopenAfterFailedRemoval() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        let issued = try await session.access()
        h.vault.failWrites(true)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        #expect(!storage.empty)
        storage.block(true)
        await h.script.setNetwork(false)
        await #expect(throws: AuthFailure.storage) { _ = try await session.signOut(.current) }
        h.vault.failWrites(false)
        storage.block(false)
        await h.script.setNetwork(true)
        let restarted = h.actor(keys: .init(storage: storage))
        let restored = try await restarted.restore()
        #expect(restored == nil)
        #expect(storage.empty)
        #expect(await h.script.grants == 1)
        #expect(await h.script.revokes == 0)
    }
}

private final class EnrollmentVault: AuthVault, RelayPrivate, @unchecked Sendable {
    let vault = TestVault()
    let attempts = Tally()
    private let lock = NSLock()
    private var blocked = true
    func allowMarks() { lock.withLock { blocked = false } }
    func read() throws -> AuthRecord? { try vault.read() }
    func write(_ record: AuthRecord?) throws {
        if record?.active?.deviceBinding != nil {
            attempts.add()
            if lock.withLock({ blocked }) { throw AuthFailure.storage }
        }
        try vault.write(record)
    }
}

extension DeviceEnrollmentTests {
    @Test func onlyTheOptionalMarkFailsDuringLoginAndFirstUse() async throws {
        let h = Harness(), storage = EnrollmentStorage(), vault = EnrollmentVault(), trace = AuthTrace()
        let session = AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: h.script.client),
                                  vault: vault, cache: h.cache, send: { request in
            try trace.record(request)
            return try await h.script.send(request)
        }, now: Date.init, sleep: { _ in }, keys: .init(storage: storage))
        try await h.login(session)
        guard let active = try vault.read()?.active else { throw AuthFailure.storage }
        let rotation = await h.script.rotation
        let unmarked = active.deviceBinding == nil && active.refresh == rotation
        #expect(unmarked)
        #expect(vault.attempts.count == 1)
        let issued = try await session.access()
        _ = try await h.list(session)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        #expect(vault.attempts.count == 2)
        vault.allowMarks()
        let signer = try await session.deviceSigner(for: issued)
        let same = try await session.deviceSigner(for: issued).publicKey == signer.publicKey
        #expect(same)
        #expect(vault.attempts.count == 3)
        #expect(storage.creations.count == 3)
        _ = try await h.list(session)
        #expect(trace.routes == ["/user_management/authenticate", "/v1/me", "/v1/cloud-v2/workspaces", "/v1/cloud-v2/workspaces"])
        #expect(await h.script.revokes == 0)
    }

    @Test func interruptedAuthorityWriteIsNotAnOptionalMarkFailure() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = h.actor(keys: .init(storage: storage))
        h.vault.interruptNextWrite()
        await #expect(throws: AuthFailure.binding) { try await h.login(session) }
        #expect(storage.creations.count == 0)
        #expect(storage.empty)
        #expect(await h.script.revokes == 1)
        let stale = try await otherAccess()
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: stale) }
    }
}

extension DeviceEnrollmentTests {
    @Test(arguments: [false, true])
    func renewalCannotReplaceAnotherDurableSignIn(marked: Bool) async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        let issued = try await session.access()
        if marked { _ = try await session.deviceSigner(for: issued) }
        await h.script.holdGrants(true)
        let renewal = Task { try await session.afterUnauthorized(issued) }
        try await waitUntil { await h.script.waitingGrants == 1 }
        guard var record = try h.vault.read(), let old = record.active else { throw AuthFailure.storage }
        var replacement = BoundRefresh(account: old.account, sub: old.sub, sid: UUID().uuidString, refresh: UUID().uuidString)
        let keys = DeviceKeyStore(storage: storage)
        replacement.deviceBinding = try keys.create(for: replacement)
        record.active = replacement
        try h.vault.write(record)
        let count = storage.creations.count
        await h.script.releaseGrants()
        if let fresh = try? await renewal.value {
            let accessible = (try? await session.deviceSigner(for: fresh)) != nil
            #expect(!accessible)
        }
        let saved = try h.vault.read()?.active
        let retained = saved?.sid == replacement.sid && saved?.refresh == replacement.refresh &&
            saved?.deviceBinding == replacement.deviceBinding
        #expect(retained)
        #expect(storage.creations.count == count)
        let valid = (try? keys.publicKey(for: replacement)) != nil
        #expect(valid)
    }

    @Test(arguments: [false, true])
    func confirmedRevocationFencesOldAndNewSigners(snapshot: Bool) async throws {
        let h = Harness(), storage = EnrollmentStorage(), refusals = Tally()
        let session = AuthSession(config: .init(channel: .alpha, version: "1.2.3", clientID: h.script.client),
                                  vault: h.vault, cache: h.cache, send: { request in
            let path = snapshot ? "/v1/auth/snapshot" : "/v1/auth/sessions/revoke-others"
            if let url = request.url, url.path == path {
                refusals.add()
                if snapshot && refusals.count == 2 { h.vault.failRead(after: 0) }
                let reply = try #require(HTTPURLResponse(url: url, statusCode: 401, httpVersion: nil, headerFields: nil))
                return (Data(#"{"error":{"code":"session_revoked"}}"#.utf8), reply)
            }
            return try await h.script.send(request)
        }, now: Date.init, sleep: { _ in }, keys: .init(storage: storage))
        try await h.login(session)
        let issued = try await session.access()
        let signer = try await session.deviceSigner(for: issued)
        if snapshot {
            await #expect(throws: AuthFailure.storage) { try await session.socketClosed(4001, using: issued) }
            #expect(h.vault.failedReads == 1)
        } else {
            do { try await session.revokeOthers(); Issue.record("Expected refusal") }
            catch let failure as AuthHTTPError { #expect(failure.status == 401) }
        }
        #expect(refusals.count == 2)
        #expect(await !signer.current())
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await signer.sign(Data()) }
        let fresh = try await session.access()
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: fresh) }
        #expect(storage.creations.count == 1)
        #expect(await h.script.grants == 2)
    }

    @Test func unmarkedSignOutWithFailedVaultCannotEnrollOnRestart() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        await h.script.setNetwork(false)
        h.vault.failWrites(true)
        await #expect(throws: AuthFailure.storage) { _ = try await session.signOut(.current) }
        #expect(storage.empty)
        #expect(!h.vault.empty)
        h.vault.failWrites(false)
        await h.script.setNetwork(true)
        let next = h.actor(keys: .init(storage: storage))
        if try await next.restore() != nil {
            let issued = try await next.access()
            await #expect(throws: DeviceKeyError.unavailable) { _ = try await next.deviceSigner(for: issued) }
        }
        #expect(storage.creations.count == 0)
        #expect(await h.script.revokes == 0)
    }

    @Test func delayedSignerLookupCannotFollowAnAccountChange() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = h.actor(keys: .init(storage: storage))
        try await h.login(session)
        let issued = try await session.access()
        let delayed = { try await session.deviceSigner(for: issued) }
        _ = try await session.signOut(.current)
        await h.script.changeBinding(account: true)
        try await h.login(session)
        let changed = try h.vault.read()?.active?.account.accountID != h.script.account
        #expect(changed)
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await delayed() }
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: issued) }
        _ = try await session.deviceSigner(for: session.access())
    }

    @Test(arguments: [false, true])
    func savedRenewalRestoresThisSignInsEligibility(marked: Bool) async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = try await existing(h, storage)
        _ = try await session.restore()
        await session.owedSignOutsSent()
        let access = try await session.access()
        let first = marked ? try await session.deviceSigner(for: access) : nil
        h.vault.failWrites(true)
        await #expect(throws: AuthFailure.storage) { _ = try await session.afterUnauthorized(access) }
        await #expect(throws: DeviceKeyError.unavailable) { _ = try await session.deviceSigner(for: access) }
        h.vault.failWrites(false)
        let fresh = try await session.access()
        let signer = try await session.deviceSigner(for: fresh)
        let same = first == nil || first?.publicKey == signer.publicKey
        #expect(same)
        #expect(await signer.current())
        #expect(storage.creations.count == 1)
        #expect(await h.script.grants == 3)
    }
}

extension DeviceEnrollmentTests {
    @Test func interruptedRotationCanRecoverOnlyItsOwnWrite() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let session = h.actor(keys: .init(storage: storage))
        try await h.login(session)
        let issued = try await session.access()
        let signer = try await session.deviceSigner(for: issued)
        h.vault.interruptNextWrite()
        await #expect(throws: AuthFailure.storage) { _ = try await session.afterUnauthorized(issued) }
        #expect(await !signer.current())
        let fresh = try await session.access()
        let same = try await session.deviceSigner(for: fresh).publicKey == signer.publicKey
        #expect(same)
        #expect(storage.creations.count == 1)
    }

    @Test func refusedRotationCannotDeleteAReplacementKey() async throws {
        let h = Harness(), storage = EnrollmentStorage()
        let keys = DeviceKeyStore(storage: storage)
        let session = h.actor(keys: keys)
        try await h.login(session)
        let issued = try await session.access()
        await h.script.configure(invalid: true)
        await h.script.holdGrants(true)
        let renewal = Task { try await session.afterUnauthorized(issued) }
        try await waitUntil { await h.script.waitingGrants == 1 }
        guard var record = try h.vault.read(), let old = record.active else { throw AuthFailure.storage }
        var replacement = BoundRefresh(account: old.account, sub: old.sub, sid: UUID().uuidString, refresh: UUID().uuidString)
        replacement.deviceBinding = try keys.create(for: replacement)
        record.active = replacement
        try h.vault.write(record)
        await h.script.releaseGrants()
        let rejected = (try? await renewal.value) == nil
        #expect(rejected)
        let kept = try h.vault.read()?.active?.deviceBinding == replacement.deviceBinding
        #expect(kept)
        let valid = (try? keys.publicKey(for: replacement)) != nil
        #expect(valid)
    }
}
