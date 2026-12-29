import Foundation
import os
import Testing
import ZerosCore
@testable import Zeros

private final class CloudProtocol: URLProtocol, @unchecked Sendable {
    struct Reply: Sendable {
        let status: Int
        let body: Data
        var headers: [String: String] = [:]
    }
    struct Step: Sendable {
        let path: String
        let check: @Sendable (URLRequest) throws -> Void
        let reply: Reply
    }
    private static let script = OSAllocatedUnfairLock(initialState: [Step]())

    static func expect(_ path: String, _ body: Data, status: Int = 200, headers: [String: String] = [:],
                       check: @escaping @Sendable (URLRequest) throws -> Void = { _ in }) {
        script.withLock { $0.append(Step(path: path, check: check, reply: .init(status: status, body: body, headers: headers))) }
    }
    static func finish() {
        let remaining = script.withLock { steps in defer { steps.removeAll() }; return steps.count }
        #expect(remaining == 0)
    }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        do {
            let url = try #require(request.url)
            let next = try #require(Self.script.withLock { $0.isEmpty ? nil : $0.removeFirst() })
            #expect(url.path == next.path)
            #expect(request.value(forHTTPHeaderField: "X-Zeros-Client") == "ios/alpha/0.1.0")
            if url.path.hasPrefix("/v1/") {
                #expect(url.host == "api-alpha.zeros.build")
                #expect(request.value(forHTTPHeaderField: "X-Zeros-Team-Sharing") == "1")
                // Some requests also name the features specific to their route.
                let extra = switch (request.httpMethod, url.lastPathComponent) {
                case (_, "connect"): String(CloudBridge.connectFeatures.dropFirst("workspace-title-code-points".count))
                case ("GET", "agent-options"): ", prompt-speed-v1, plan-usage-v1"
                case ("POST", "github"): ", partial-checks-v1"
                case ("POST", "history"): ", interaction-result-v1, context-compact-v1, chat-closed-at-v1"
                case ("GET", "prompts"): ", prompt-start-failed-v1, prompt-cancel-cause-v1, prompt-begun-v1, prompt-wake-v1, prompt-stopper-v1, prompt-speed-v1"
                case ("POST", "prompts"): ", prompt-speed-v1, prompt-wake-v1"
                case ("POST", "edit"): ", chat-closed-at-v1"
                case ("POST", "stop"): ", prompt-stop-target-v1"
                default: ""
                }
                let features = "workspace-title-code-points" + extra
                #expect(request.value(forHTTPHeaderField: "X-Zeros-Client-Features") == features)
                let authorized = request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("Bearer ") == true
                #expect(authorized)
                #expect(request.value(forHTTPHeaderField: "X-Zeros-Chat-Cache") == nil)
            }
            try next.check(request)
            let response = try #require(HTTPURLResponse(url: url, statusCode: next.reply.status, httpVersion: nil, headerFields: next.reply.headers))
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: next.reply.body)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
}

@MainActor @Suite(.serialized)
struct LiveTransportTests {
    @Test func theBridgeAsksForCompactionOnTheUpgradeAndKeepsExplicitWake() throws {
        let url = try #require(URL(string: "wss://example.test/bridge"))
        let request = WebSocketBridge.request(url: url, protocols: ["bridge", CloudBridge.explicitWake])
        let features = try #require(request.value(forHTTPHeaderField: "X-Zeros-Client-Features"))
            .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(features.contains("context-compact-v1"))
        #expect(features.contains("cut-revision-v1"))
        #expect(request.value(forHTTPHeaderField: "Sec-WebSocket-Protocol") == "bridge, " + CloudBridge.explicitWake)
    }

    private let list = "/v1/cloud-v2/workspaces"
    private let org = "22222222-2222-4222-8222-222222222222"
    private let ws = "44444444-4444-4444-8444-444444444444"
    private let client = UUID().uuidString, sub = UUID().uuidString, sid = UUID().uuidString

    private func fixture(_ name: String) throws -> Data {
        try Data(contentsOf: #require(Bundle.main.url(forResource: name, withExtension: "json")))
    }

    private func enqueueGrant() throws {
        let claims: [String: Any] = ["sub": sub, "sid": sid, "client_id": client, "exp": Date().addingTimeInterval(3600).timeIntervalSince1970]
        let parts = try JSONSerialization.data(withJSONObject: claims).base64EncodedString().replacingOccurrences(of: "=", with: "")
        let value: [String: Any] = ["access_token": UUID().uuidString + "." + parts + "." + UUID().uuidString,
            "refresh_token": UUID().uuidString, "user": ["id": sub, "email": "ada@example.invalid", "email_verified": true]]
        CloudProtocol.expect("/user_management/authenticate", try JSONSerialization.data(withJSONObject: value))
    }

    private func login(now: @escaping @Sendable () -> Date = Date.init) async throws -> (SessionStore, NativeAccount, LiveTransport, OrganizationStores) {
        let (session, native) = try await signIn(now: now)
        return try (session, native, #require(native.live), #require(session.scope))
    }

    /// Signs in with `identity` as sign-in's `/v1/me` answer, then opens the session.
    private func signIn(identity: Data? = nil, now: @escaping @Sendable () -> Date = Date.init) async throws -> (SessionStore, NativeAccount) {
        let config = NativeAuthConfig(channel: .alpha, version: "0.1.0", clientID: client)
        let network = URLSessionConfiguration.ephemeral
        network.protocolClasses = [CloudProtocol.self]
        network.urlCache = nil
        let native = NativeAccount(config: config, liveReads: true) { signedOut in
            AuthSession.scripted(config: config, configuration: network, now: now, signedOut: signedOut)
        }
        let auth = try #require(native.auth)
        let start = try await auth.begin()
        let state = try #require(URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "state" }?.value)
        try enqueueGrant()
        CloudProtocol.expect("/v1/me", try identity ?? fixture("FixtureIdentity"))
        let me = try await auth.complete(#require(URL(string: config.scheme + "://auth/callback#code=fixture&state=" + state)))
        await native.restore()
        let cache = GRDBChatCache.inMemory()
        try await cache.activate(.init(environment: config.environment, accountID: me.user.id))
        let session = SessionStore(native: native, cache: cache, now: now)
        await session.open()
        return (session, native)
    }

    private func expectHistory(_ op: String, _ result: Data) {
        CloudProtocol.expect(list + "/" + ws + "/history", result) { request in
            #expect(request.httpMethod == "POST")
            let data: Data
            if let body = request.httpBody { data = body }
            else {
                let stream = try #require(request.httpBodyStream)
                stream.open()
                defer { stream.close() }
                var buffer = [UInt8](repeating: 0, count: 4096)
                let count = stream.read(&buffer, maxLength: buffer.count)
                data = Data(buffer.prefix(max(0, count)))
            }
            let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(body["op"] as? String == op)
            if op != "chats.list" { #expect((body["params"] as? [String: Any])?["chatId"] as? String == "chat-1") }
        }
    }

    @Test func checkAgainReadsPastSignInsEmptyOrganizationList() async throws {
        defer { CloudProtocol.finish() }
        var me = try #require(JSONSerialization.jsonObject(with: fixture("FixtureIdentity")) as? [String: Any])
        me["organizations"] = [Any]()
        let (session, _) = try await signIn(identity: JSONSerialization.data(withJSONObject: me))
        #expect(session.scope == nil && session.organizations.isEmpty && session.identity.value != nil)
        // Opening again reads nothing: sign-in's answer stands until Check again.
        await session.open()
        #expect(session.scope == nil)
        CloudProtocol.expect("/v1/me", try fixture("FixtureIdentity"))
        await session.checkAgain()
        #expect(session.scope != nil && !session.organizations.isEmpty)
        // A later open keeps the server's answer instead of putting sign-in's empty list back.
        await session.open()
        #expect(!session.organizations.isEmpty)
    }

    @Test func historyIdentifiesTheOneChatThatIsGone() async throws {
        defer { CloudProtocol.finish() }
        let (_, _, _, stores) = try await login()
        let key = stores.key.workspace(ws), chat = ChatCacheKey(workspace: key, chatID: "chat-1")
        CloudProtocol.expect(list, try fixture("FixtureWorkspaces"))
        await stores.workspaces.load()
        expectHistory("chats.list", try fixture("FixtureSessions"))
        await stores.workspaces.loadSessions(in: key)
        let store = try #require(stores.chats.store(for: chat))
        try #require(stores.authorizes(.chat(chat)))
        let body = #"{"error":{"code":"chat_not_found","message":"Conversation not found"}}"#
        CloudProtocol.expect(list + "/" + ws + "/history", Data(body.utf8), status: 404)
        await store.open()
        #expect(!stores.authorizes(.chat(chat)))
    }

    @Test func coldAndWarmOpensHaveBoundedRequests() async throws {
        defer { CloudProtocol.finish() }
        let clock = OSAllocatedUnfairLock(initialState: Date())
        let (_, native, transport, stores) = try await login(now: { clock.withLock { $0 } })
        let reads = WorkspaceReads()
        let key = stores.key.workspace(ws), chat = ChatCacheKey(workspace: key, chatID: "chat-1")
        let listing = try fixture("FixtureWorkspaces")
        CloudProtocol.expect(list, listing) { request in
            let url = try #require(request.url)
            let items = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            #expect(Set(items.map(\.name)) == ["organizationId", "archived", "limit"])
            #expect(items.contains(.init(name: "archived", value: "exclude")))
        }
        await reads.open(nil, in: stores, live: true)
        stores.workspaces.backgrounded()
        clock.withLock { $0.addTimeInterval(59) }
        await reads.open(nil, in: stores, live: true)
        #expect(native.auth?.diagnostics.screenCounts["Home"] == 2)
        let listBody = try #require(JSONSerialization.jsonObject(with: listing) as? [String: Any])
        let row = try #require((listBody["workspaces"] as? [[String: Any]])?.first)
        CloudProtocol.expect(list + "/" + ws, try JSONSerialization.data(withJSONObject: ["workspace": row]))
        expectHistory("chats.list", try fixture("FixtureSessions"))
        await reads.open(.workspace(key), in: stores, live: true)
        #expect(native.auth?.diagnostics.screenCounts["Workspace"] == 2)
        await reads.open(nil, in: stores, live: true)
        #expect(native.auth?.diagnostics.screenCounts["Home"] == 2)
        expectHistory("chats.list", try fixture("FixtureSessions"))
        await reads.open(.workspace(key), in: stores, live: true)
        #expect(native.auth?.diagnostics.screenCounts["Workspace"] == 3)
        let store = try #require(stores.chats.store(for: chat))
        expectHistory("messages.range", Data(#"{"result":{"fromIndex":0,"toIndex":0,"revision":4,"messageCount":0,"rows":[]}}"#.utf8))
        await reads.open(.chat(chat), in: stores, live: true)
        #expect(!store.transcript.failed)
        #expect(native.auth?.diagnostics.screenCounts["Chat"] == 1)
        await reads.open(nil, in: stores, live: true)
        expectHistory("messages.since", Data(#"{"result":{"resync":false,"fromRevision":4,"revision":4,"messageCount":0,"rows":[]}}"#.utf8))
        await reads.open(.chat(chat), in: stores, live: true)
        #expect(!store.transcript.failed)
        #expect(native.auth?.diagnostics.screenCounts["Chat"] == 2)
        stores.workspaces.backgrounded()
        clock.withLock { $0.addTimeInterval(59) }
        await reads.open(.chat(chat), in: stores, live: true, stream: ScriptedCoverage(.proven))
        #expect(native.auth?.diagnostics.screenCounts["Chat"] == 2)
        // Signed in but with no stream answer proving the chat: one catch-up read.
        stores.workspaces.backgrounded()
        clock.withLock { $0.addTimeInterval(59) }
        expectHistory("messages.since", Data(#"{"result":{"resync":false,"fromRevision":4,"revision":4,"messageCount":0,"rows":[]}}"#.utf8))
        await reads.open(.chat(chat), in: stores, live: true, stream: native.stream)
        #expect(native.auth?.diagnostics.screenCounts["Chat"] == 3)
        stores.workspaces.backgrounded()
        clock.withLock { $0.addTimeInterval(60) }
        CloudProtocol.expect(list, listing)
        await reads.open(nil, in: stores, live: true)
        #expect(native.auth?.diagnostics.screenCounts["Home"] == 3)
        CloudProtocol.expect("/v1/me", try fixture("FixtureIdentity"))
        _ = try await transport.identity(for: key.account)
        CloudProtocol.expect("/v1/cloud-v2/organizations/" + org + "/computer/repositories", try fixture("FixtureRepositories"))
        _ = try await transport.repositories(stores.key)
        CloudProtocol.expect("/v1/cloud-v2/organizations/" + org + "/repository-icons",
                             Data(#"{"icons":[{"repository":"example/notes","icon":{"kind":"emoji","value":"🚀"}}],"canEdit":false}"#.utf8))
        #expect(try await transport.repositoryIcons(stores.key).icons == ["example/notes": .emoji("🚀")])
        CloudProtocol.expect(list + "/" + ws + "/prompts", try fixture("FixturePrompts")) { request in
            let url = try #require(request.url)
            let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            #expect(Set(query.map(\.name)) == ["chatId", "limit", "after", "includePayload"])
        }
        _ = try await transport.prompts(chat, query: .init(chatId: chat.chatID))
    }

    @Test func cleanRenewalCostsOneEventsReconnectAndNoReads() async throws {
        defer { CloudProtocol.finish() }
        let connections = OSAllocatedUnfairLock(initialState: 0)
        let clock = OSAllocatedUnfairLock(initialState: Date())
        let (_, native, _, _) = try await login(now: { clock.withLock { $0 } })
        let auth = try #require(native.auth)
        let url = "/v1/auth/events", headers = ["Content-Type": "text/event-stream"]
        let hints = OSAllocatedUnfairLock(initialState: [WorkspaceHint]())
        let change = #"{"organizationId":"\#(org)","payload":{"resource":"cloud_workspace","workspaceId":"\#(ws)","change":"updated"}}"#
        let first = "event: ready\ndata: {\"cursor\":0}\n\nid: 9\nevent: organization.data_changed\ndata: \(change)\n\nid: 10\n"
        CloudProtocol.expect(url, Data(first.utf8), headers: headers) { request in
            #expect(request.value(forHTTPHeaderField: "Last-Event-ID") == nil)
        }
        try enqueueGrant()
        let second = "event: ready\ndata: {\"cursor\":9}\n\nid: 9\nevent: session.revoked\ndata: {}\n\n"
        CloudProtocol.expect(url, Data(second.utf8), headers: headers) { request in
            #expect(request.value(forHTTPHeaderField: "Last-Event-ID") == "9")
        }
        await auth.monitorForeground(onFailure: { _ in Issue.record("Unexpected terminal failure") },
                                     onGap: { Issue.record("Clean renewal is not a gap") },
                                     onHint: { hint in hints.withLock { $0.append(hint) } }, canConnect: {
            let attempt = connections.withLock { $0 += 1; return $0 }
            if attempt == 2 { clock.withLock { $0.addTimeInterval(3550) } }
            return attempt <= 2
        })
        #expect(hints.withLock { $0 } == [WorkspaceHint(organizationID: org, workspaceID: ws)])
        #expect(auth.diagnostics.screenCounts["Account events"] == 2)
        #expect(auth.diagnostics.screenCounts["Home"] == 1)
    }

    @Test func eventsUpgradeKeepsTheSessionAndStopsCloudReads() async throws {
        defer { CloudProtocol.finish() }
        let (_, native, transport, stores) = try await login()
        let auth = try #require(native.auth)
        CloudProtocol.expect("/v1/auth/events", Data("{".utf8), status: 426)
        await auth.monitorForeground(onFailure: { failure in await native.stop(failure) })
        #expect(native.phase == .upgradeRequired(nil) && native.identity != nil)
        await #expect(throws: AuthFailure.upgradeRequired(nil)) {
            _ = try await transport.identity(for: stores.key.account)
        }
    }

    @Test(arguments: [true, false]) func upgradeStopsReadsWithoutRevokingUntilSignOut(validBody: Bool) async throws {
        defer { CloudProtocol.finish() }
        let (_, native, transport, stores) = try await login()
        let body = validBody ? #"{"error":{"code":"client_upgrade_required","minimumVersion":"2.0.0"}}"# : "{"
        CloudProtocol.expect(list, Data(body.utf8), status: 426)
        let failure = AuthFailure.upgradeRequired(validBody ? "2.0.0" : nil)
        for _ in 0..<2 {
            await #expect(throws: failure) { _ = try await transport.workspaces(stores.key, query: .init(organizationId: org)) }
        }
        #expect(native.phase == .upgradeRequired(validBody ? "2.0.0" : nil))
        #expect(native.identity != nil)
        CloudProtocol.expect("/auth/ios-revoke", Data())
        await native.logout(.current)
        #expect(native.phase == .signedOut && native.identity == nil)
    }

    @Test func agentOptionsAreReadAndAnOlderServerKeepsTheChatsAgent() async throws {
        defer { CloudProtocol.finish() }
        let (_, native, transport, stores) = try await login()
        let key = stores.key.workspace(ws)
        let path = list + "/" + ws + "/agent-options"
        let body = """
        {"workspaceId":"\(ws)","agents":[{"id":"claude","name":"Claude","available":true,"defaultModel":"m",
         "models":[{"id":"m","label":"M","effortLevels":[]}]}],
         "permissionModes":[{"id":"bypass","label":"Full access"}],"defaultPermissionMode":"bypass"}
        """
        CloudProtocol.expect(path, Data(body.utf8)) { #expect($0.httpMethod == "GET") }
        #expect(try await transport.agentOptions(key)?.offeredAgents.map(\.id) == ["claude"])
        CloudProtocol.expect(path, Data(#"{"error":{"code":"not_found","message":"Not found"}}"#.utf8), status: 404)
        #expect(try await transport.agentOptions(key) == nil)
        CloudProtocol.expect(path, Data(body.replacingOccurrences(of: ws, with: "55555555-5555-4555-8555-555555555555").utf8))
        await #expect(throws: ShellError.mismatchedOwner) { _ = try await transport.agentOptions(key) }
        #expect(native.auth?.diagnostics.screenCounts["Send"] == 3)
    }

    @Test func aDelayedSendAsksForTheStopCountWithoutWakingTheWorkspace() async throws {
        defer { CloudProtocol.finish() }
        let (_, _, transport, stores) = try await login()
        let key = ChatCacheKey(workspace: stores.key.workspace(ws), chatID: "chat-1")
        let path = list + "/" + ws + "/prompts"
        let page = #"{"items":[],"nextAfter":null,"queueRevision":0,"epoch":"3","stopCount":"3.4.0"}"#
        CloudProtocol.expect(path, Data(page.utf8)) { request in
            #expect(request.httpMethod == "GET")
            #expect(request.url?.query?.contains("chatId=chat-1") == true)
        }
        let read = try await transport.prompts(key, query: .init(chatId: key.chatID, limit: 1, includePayload: .omitted))
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(read)) as? [String: Any]
        #expect(encoded?["stopCount"] as? String == "3.4.0")
        let request = CloudPromptRequest(chatId: key.chatID, userMessageId: UUID().uuidString.lowercased(), agentId: .claude,
                                         prompt: [.text(text: "Look again", annotations: nil)], startedAt: 1000)
        var body = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
        body["expectedStopCount"] = "3.4.0"
        CloudProtocol.expect(path, Data(#"{"error":{"code":"workspace_stopped"}}"#.utf8), status: 409)
        let sent = await transport.send(key, body: try JSONSerialization.data(withJSONObject: body))
        #expect(sent == .refused("workspace_stopped"))
    }

    @Test func theChecksReadAsksForPartialResults() async throws {
        defer { CloudProtocol.finish() }
        let (_, _, transport, stores) = try await login()
        let reply = #"{"authority":{"repositoryId":"1"},"result":{"checks":[],"partial":{"refused":["statuses"],"unseen":[]}}}"#
        CloudProtocol.expect(list + "/" + ws + "/github", Data(reply.utf8))
        let got: CloudGithubReply<CloudPullRequestChecks> = try await transport.github(stores.key.workspace(ws), .checks(12))
        #expect(got.result.partial?.unseen == [])
    }

    @Test func bridgeTicketNeverWakesTheWorkspaceAndOnlyOpensASecureSocket() async throws {
        defer { CloudProtocol.finish() }
        let (_, native, transport, stores) = try await login()
        let key = stores.key.workspace(ws)
        let path = list + "/" + ws + "/connect"
        let ticket = CloudBridgeTicket(url: "wss://relay.example.invalid/x", protocols: ["zeros.cloud.v2", "ticket"], expiresAt: "")
        let socket = WebSocketBridge.request(url: try #require(URL(string: ticket.url)), protocols: ticket.offeredProtocols)
        #expect(socket.value(forHTTPHeaderField: "Sec-WebSocket-Protocol") == "zeros.cloud.v2, ticket, zeros.cloud.v2.explicit-wake")
        let features = socket.value(forHTTPHeaderField: "X-Zeros-Client-Features")
        #expect(features == CloudBridge.connectFeatures)
        #expect(features?.components(separatedBy: ", ").contains("attachment-resume-v1") == true)
        let ask: @Sendable (URLRequest) throws -> Void = { request in
            #expect(request.httpMethod == "POST")
            #expect(request.url?.query == "wakePolicy=explicit")
            #expect(request.value(forHTTPHeaderField: "Idempotency-Key") != nil)
        }
        // A stopped workspace (the control plane's own code) is told apart from a refusal, so listening asks again later.
        CloudProtocol.expect(path, Data(#"{"error":{"code":"cloud_workspace_not_running","message":"Not running"}}"#.utf8),
                             status: 409, check: ask)
        let stopped = await #expect(throws: CloudRefusal.self) { _ = try await transport.openBridge(key) }
        #expect(stopped?.status == 409 && stopped?.code == LiveAskConnection.notRunning)
        CloudProtocol.expect(path, Data(#"{"error":{"code":"forbidden","message":"No"}}"#.utf8), status: 403, check: ask)
        let refused = await #expect(throws: CloudRefusal.self) { _ = try await transport.openBridge(key) }
        #expect(refused?.status == 403 && refused?.code == "forbidden")
        let insecure = #"{"url":"ws://relay.example.invalid/x","protocols":["zeros.cloud.v2"],"expiresAt":"2026-01-01T00:00:00Z"}"#
        CloudProtocol.expect(path, Data(insecure.utf8), check: ask)
        await #expect(throws: BridgeTicketInvalid()) { _ = try await transport.openBridge(key) }
        #expect(native.auth?.diagnostics.screenCounts["Send"] == 3)
    }

    @Test func statusMappingAndOwnerBinding() async throws {
        defer { CloudProtocol.finish() }
        let (_, native, transport, stores) = try await login()
        func read() async throws { _ = try await transport.workspaces(stores.key, query: .init(organizationId: org)) }
        CloudProtocol.expect(list, Data(), status: 401)
        try enqueueGrant()
        CloudProtocol.expect(list, try fixture("FixtureEmptyPage"))
        try await read()
        CloudProtocol.expect(list, Data(), status: 401)
        try enqueueGrant()
        CloudProtocol.expect(list, Data(), status: 401)
        await #expect(throws: AuthHTTPError.self) { try await read() }
        CloudProtocol.expect(list, Data(#"{"error":"maintenance"}"#.utf8), status: 503, headers: ["Retry-After": "7"])
        await #expect(throws: CloudReadFailure.maintenance(retryAfter: 7)) { try await read() }
        for status in [408, 429, 500, 503] {
            CloudProtocol.expect(list, Data(), status: status)
            await #expect(throws: CloudReadFailure.transient) { try await read() }
        }
        CloudProtocol.expect(list, Data(), status: 409)
        await #expect(throws: CloudReadFailure.unavailable) { try await read() }
        CloudProtocol.expect("/v1/me", Data(try String(decoding: fixture("FixtureIdentity"), as: UTF8.self)
            .replacingOccurrences(of: stores.key.account.accountID, with: "other").utf8))
        await #expect(throws: ShellError.mismatchedOwner) { _ = try await transport.identity(for: stores.key.account) }
        CloudProtocol.expect(list, Data(#"{"error":{"code":"unauthorized","message":"[AUTH_CLIENT_ID_REJECTED]"}}"#.utf8), status: 401)
        await #expect(throws: AuthFailure.clientDisabled) { try await read() }
        #expect(native.phase == .serverDisabled && native.identity == nil)
    }
}
