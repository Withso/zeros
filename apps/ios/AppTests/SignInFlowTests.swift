import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Answers as the sign-in provider and the server do, for one account.
private actor SignInServer {
    let client = UUID().uuidString, subject = UUID().uuidString, sid = UUID().uuidString
    private let identity: Data, list: Data
    private(set) var grants = 0, revokes = 0, reads = 0
    /// The account waits for its deletion.
    private(set) var deletion: String?
    private var offline = false
    private var outdated = false, wantsNewSignIn = false, refusesRestore = false

    init(identity: Data, list: Data) {
        self.identity = identity
        self.list = list
    }

    func delete() { deletion = UUID().uuidString }
    func disconnect() { offline = true }
    func outdate() { outdated = true }
    /// The account can be restored only with a sign-in made after now.
    func wantNewSignIn() { wantsNewSignIn = true }
    func refuseRestore(_ refuses: Bool) { refusesRestore = refuses }

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        if offline { throw URLError(.notConnectedToInternet) }
        let url = try #require(request.url)
        var status = 200
        var body = Data("{}".utf8)
        func refuse(_ code: String, _ with: Int) {
            status = with
            body = Data(#"{"error":{"code":"\#(code)"}}"#.utf8)
        }
        switch url.path {
        case "/user_management/authenticate":
            grants += 1
            let sent = (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data())) as? [String: String]
            if sent?["grant_type"] == "authorization_code" { wantsNewSignIn = wantsNewSignIn && grants == 1 }
            let claims = try JSONSerialization.data(withJSONObject: [
                "sub": subject, "sid": sid, "client_id": client, "exp": Date().addingTimeInterval(3600).timeIntervalSince1970,
            ] as [String: Any])
            let payload = claims.base64EncodedString().replacingOccurrences(of: "=", with: "")
                .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
            body = try JSONSerialization.data(withJSONObject: [
                "access_token": "a.\(payload).b", "refresh_token": UUID().uuidString,
                "user": ["id": subject, "email": "ada@example.invalid", "email_verified": true] as [String: Any],
            ] as [String: Any])
        case _ where outdated && url.path.hasPrefix("/v1/"): refuse("client_upgrade_required", 426)
        case "/v1/me": if deletion == nil { body = identity } else { refuse("account_deleted", 401) }
        case "/v1/account/deletion":
            body = Data(#"{"deletion":{"id":"\#(deletion ?? "")","state":"scheduled","purgeAfter":"2026-12-26T09:30:00.000Z"}}"#.utf8)
        case "/v1/account/deletion/restore":
            if refusesRestore { refuse("internal_error", 500) }
            else if wantsNewSignIn { refuse("reauthentication_required", 403) }
            else { deletion = nil }
        case "/auth/ios-revoke": revokes += 1
        case "/v1/cloud-v2/workspaces":
            reads += 1
            body = list
        default: status = 404
        }
        return try (body, #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)))
    }
}

@MainActor
struct SignInFlowTests {
    private let browser = NativeAuthBrowser()
    private let words = (failed: String(localized: "Sign-in didn’t finish"), kept: String(localized: "Couldn’t restore your account"))

    private func makeServer() throws -> SignInServer {
        func fixture(_ name: String) throws -> Data {
            try Data(contentsOf: #require(Bundle.main.url(forResource: name, withExtension: "json")))
        }
        return try SignInServer(identity: fixture("FixtureIdentity"), list: fixture("FixtureWorkspaces"))
    }

    /// The app as launched on `vault`, with what earlier launches saved in `cache`. Its sign-in page ends as `page` says.
    private func launch(_ server: SignInServer, vault: ScriptedVault = ScriptedVault(), cache: GRDBChatCache = .inMemory(),
                        page: @escaping () throws -> String = { "code=fixture" }) -> (SessionStore, NativeAccount) {
        let config = NativeAuthConfig(channel: .alpha, version: "0.1.0", clientID: server.client)
        let account = NativeAccount(config: config, liveReads: true) { signedOut in
            .scripted(config: config, vault: vault, savedIdentity: { await SavedIdentity.read(cache, $0) },
                      send: { try await server.respond($0) }, signedOut: signedOut)
        }
        account.scriptedBrowser = { start in
            let state = URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "state" }?.value
            return try #require(URL(string: "\(config.scheme)://auth/callback#\(page())&state=\(state ?? "")"))
        }
        return (SessionStore(native: account, cache: cache), account)
    }

    private func said(_ account: NativeAccount) -> String? { account.notice.map { String(localized: $0) } }

    private func waitsForDeletion(_ phase: NativeAccount.Phase) -> Bool {
        if case .deletionScheduled(let deletion) = phase { return deletion.email == "ada@example.invalid" }
        return false
    }

    @Test func aSignInThatFailsSaysSoAndOneYouCloseDoesNot() async throws {
        var pages: [() throws -> String] = [{ throw CancellationError() }, { "error=provider_error" },
                                            { throw AuthFailure.missingCallback }, { "code=fixture" }]
        let (session, account) = try launch(makeServer(), page: { try pages.removeFirst()() })
        #expect(session.place == .opening)
        await account.restore()
        #expect(session.place == .welcome)
        for expected in [nil, words.failed, words.failed] {
            await account.login(using: browser)
            #expect(session.place == .welcome && said(account) == expected && !account.signingIn && !account.working)
        }
        await account.login(using: browser)
        #expect(account.phase == .signedIn && account.notice == nil)
        #expect(session.place == .opening)
        await session.open()
        #expect(session.place == .home)
    }

    @Test func anAccountThatWaitsForItsDeletionCanBeRestored() async throws {
        let server = try makeServer(), (session, account) = launch(server)
        await server.delete()
        await server.refuseRestore(true)
        await account.restore()
        await account.login(using: browser)
        guard case .deletion(let deletion) = session.place else { Issue.record("No way to restore the account"); return }
        #expect(deletion.date == (try Date("2026-12-26T09:30:00Z", strategy: .iso8601)))
        #expect(session.accountName == "ada@example.invalid" && account.notice == nil)
        await session.open()
        #expect(session.scope == nil, "nothing of the account opens")

        await account.restoreAccount(using: browser)
        #expect(waitsForDeletion(account.phase) && said(account) == words.kept)
        await server.refuseRestore(false)
        await account.restoreAccount(using: browser)
        #expect(account.phase == .signedIn && account.notice == nil)
        await session.open()
        #expect(session.place == .home)
        #expect(await server.revokes == 0)
    }

    @Test func aServerThatWantsANewSignInGetsOne() async throws {
        let server = try makeServer()
        var pages = 0
        let (session, account) = launch(server, page: { pages += 1; if pages == 2 { throw CancellationError() }; return "code=fixture" })
        await server.delete()
        await server.wantNewSignIn()
        await account.restore()
        await account.login(using: browser)
        // Its page closed: the account waits as before, and nothing is said.
        await account.restoreAccount(using: browser)
        #expect(waitsForDeletion(account.phase) && account.notice == nil && pages == 2)
        await account.restoreAccount(using: browser)
        #expect(account.phase == .signedIn && pages == 3)
        await session.open()
        #expect(session.place == .home)
    }

    @Test func signingOutLeavesTheAccountToItsDeletion() async throws {
        let server = try makeServer(), (session, account) = launch(server)
        await server.delete()
        await account.restore()
        await account.login(using: browser)
        await account.logout(.current)
        #expect(session.place == .welcome && account.notice == nil)
        for _ in 0..<200 where await server.revokes == 0 { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await server.revokes == 1)
        #expect(await server.deletion != nil)
    }

    @Test func offlineWorkspaceDeliveryUsesTheSavedOwnerOnlyOnce() async throws {
        let server = try makeServer(), vault = ScriptedVault(), cache = GRDBChatCache.inMemory()
        let (first, signedIn) = launch(server, vault: vault, cache: cache)
        await signedIn.restore()
        await signedIn.login(using: browser)
        try await cache.activate(.init(environment: "alpha", accountID: #require(signedIn.identity).user.id))
        await first.open()
        await first.identitySaved()
        let scope = try #require(first.scope)
        await scope.workspaces.load()
        let id = try #require(scope.workspaces.documents.first?.id)
        await scope.workspaces.savesSettled()
        await server.disconnect()
        let (session, account) = launch(server, vault: vault, cache: cache)
        let bundle = AppChannel.alpha.rawValue
        let url = try #require(URL(string: bundle + "://workspace/" + scope.key.organizationID + "/" + id))
        session.entries.receive(try #require(AppDestination(url, bundle: bundle)), in: session)
        await account.restore()
        try #require(account.unverified)
        await session.open()
        let saved = try #require(session.scope)
        #expect(session.entries.take(in: session, scope: saved) == .workspace(scope.key.workspace(id)))
        await saved.workspaces.load()
        #expect(saved.workspaces.document(scope.key.workspace(id)) != nil)
        session.entries.verified()
        #expect(session.entries.take(in: session, scope: saved) == nil)
        session.entries.receive(.shortcut(saved.key, workspace: id), in: session)
        #expect(session.entries.take(in: session, scope: saved) == nil)
        session.select(session.organizations[1].id)
        let other = try #require(session.scope)
        session.entries.verified()
        #expect(session.entries.take(in: session, scope: other) == nil)
    }

    @Test func aVersionThatStoppedWorkingOpensOnWhatItSaved() async throws {
        let server = try makeServer(), vault = ScriptedVault(), cache = GRDBChatCache.inMemory()
        let (first, signedIn) = launch(server, vault: vault, cache: cache)
        await signedIn.restore()
        await signedIn.login(using: browser)
        try await cache.activate(.init(environment: "alpha", accountID: #require(signedIn.identity).user.id))
        await first.open()
        await first.identitySaved()
        let home = try #require(first.scope?.workspaces)
        await home.load()
        try #require(!home.documents.isEmpty)
        await home.savesSettled()

        await server.outdate()
        let reads = await server.reads
        let (session, account) = launch(server, vault: vault, cache: cache)
        await account.restore()
        #expect(session.place == .outdated && account.identity?.user.id == signedIn.identity?.user.id)
        await session.open()
        let saved = try #require(session.scope?.workspaces)
        await saved.load()
        #expect(Set(saved.documents.map(\.id)) == Set(home.documents.map(\.id)))
        #expect(await server.reads == reads, "a version the server refuses reads nothing")
        #expect(session.place == .outdated)
        // Nothing it could show belongs to anyone who never signed in here.
        let (fresh, stranger) = launch(server)
        await stranger.restore()
        await stranger.login(using: browser)
        await fresh.open()
        #expect(fresh.place == .outdated && fresh.scope == nil)
    }
}
