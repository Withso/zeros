import Foundation
import os
import Testing
import ZerosCore
@testable import Zeros

/// What this app sends to the control plane, and what it can't read an answer without: `ServerContract.json`. The control
/// plane's own tests send these requests and check its answers against their copy of it, `ios-next.json`, so a server
/// change that breaks this app fails there. After a change here, run these tests with
/// TEST_RUNNER_UPDATE_CLIENT_CONTRACT=1 and copy the file over theirs.
@MainActor struct ServerContractTests {
    private static let committed = URL(filePath: #filePath).deletingLastPathComponent()
        .appending(path: "ServerContract.json")
    private static let org = "22222222-2222-4222-8222-222222222222", workspace = "44444444-4444-4444-8444-444444444444"
    private static let project = "88888888-8888-4888-8888-888888888888"
    private static let request = "77777777-7777-4777-8777-777777777777"
    /// The replay fills these with its own; any other id in a request would be one no server knows.
    private static let names = [project: "{projectId}", org: "{organizationId}", workspace: "{workspaceId}", request: "{requestId}",
                                "contract-chat": "{chatId}", "example/project": "{repository}", "contract-model": "{model}"]

    @Test(arguments: [429, 503, 0, 409, 403])
    func onlyARefusalClearsComments(_ status: Int) async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let key = OrganizationKey(account: account, organizationID: Self.org).workspace(Self.workspace)
        let pull = PullRequestWork(workspace: key, transport: transport, now: Date.init) { nil }
        wire.pull(head: "a", base: "b")
        await pull.read()
        let reviews = ReviewWork()
        await reviews.read(pull, transport: ReviewScript())
        try #require(reviews.page(pull)?.rows.count == 2)

        let code = status == 503 ? "maintenance" : status == 429 ? "rate_limited" : "github_authorization_expired"
        wire.answer(Data(#"{"error":{"code":"\#(code)"}}"#.utf8), status: status)
        await reviews.read(pull, transport: transport)
        #expect(wire.sent()?.url?.lastPathComponent == "github")
        if status == 409 || status == 403 {
            #expect(reviews.page(pull) == nil)
        } else {
            #expect(reviews.page(pull)?.rows.map(\.id) == ["github:T1", "review:2"])
        }
    }

    @Test(arguments: ["head", "base"])
    func checksMovingToAnotherRevisionRetireInlineRows(_ change: String) async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let key = OrganizationKey(account: account, organizationID: Self.org).workspace(Self.workspace)
        let pull = PullRequestWork(workspace: key, transport: transport, now: Date.init) { nil }
        wire.pull(head: "a", base: "b")
        await pull.read()
        let reviews = ReviewWork()
        await reviews.read(pull, transport: ReviewScript())
        let held = try #require(reviews.page(pull)?.rows.first)
        #expect(held.id == "github:T1")
        #expect(reviews.canAdd(held, to: pull))

        let head = change == "head" ? "new" : "a", base = change == "base" ? "new" : "b"
        wire.pull(head: head, base: base)
        await pull.read()
        try #require(pull.pull?.headSha == "new" || pull.pull?.baseSha == "new")
        #expect(reviews.page(pull)?.rows.map(\.id) == ["review:2"])
        #expect(!reviews.canAdd(held, to: pull))
        let next = ReviewScript(head: head, base: base)
        for _ in 0..<2 { await reviews.read(pull, transport: next, ifChanged: true) }
        #expect(await next.calls.count == 3)
        let fresh = try #require(reviews.page(pull)?.rows.first)
        #expect(fresh.id == held.id)
        #expect(reviews.canAdd(fresh, to: pull))
        #expect(!reviews.canAdd(held, to: pull))
    }

    @Test func aTimedOutTimelineNeverMovesOldTextOntoAnotherRevision() async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let key = OrganizationKey(account: account, organizationID: Self.org).workspace(Self.workspace)
        let pull = PullRequestWork(workspace: key, transport: transport, now: Date.init) { nil }
        wire.pull(head: "a", base: "b")
        await pull.read()
        let reviews = ReviewWork()
        await reviews.read(pull, transport: ReviewScript())
        let old = try #require(reviews.page(pull)?.rows.first { $0.id == "review:2" })
        #expect(reviews.canAdd(old, to: pull))
        wire.pull(head: "new", base: "b")
        await pull.read()
        let unavailable = ReviewScript(head: "new", base: "b")
        await unavailable.resolve()
        await reviews.read(pull, transport: unavailable)
        #expect(!reviews.canAdd(old, to: pull))
        let page = try #require(reviews.page(pull))
        #expect(page.timeline == nil)
        #expect(page.rows.allSatisfy { !reviews.canAdd($0, to: pull) })
        await reviews.read(pull, transport: ReviewScript(head: "new", base: "b"))
        let fresh = try #require(reviews.page(pull)?.rows.first { $0.id == "review:2" })
        #expect(reviews.canAdd(fresh, to: pull))
        #expect(!reviews.canAdd(old, to: pull))
    }

    @Test func agentOptionsAndPromptsAskForOptionalFieldFeatures() async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let key = OrganizationKey(account: account, organizationID: Self.org).workspace(Self.workspace)
        func features() -> [String] {
            (wire.sent()?.value(forHTTPHeaderField: "X-Zeros-Client-Features") ?? "")
                .split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        }
        wire.answer(try JSONEncoder().encode(sample("workspaces.agent-options")))
        _ = try await transport.agentOptions(key)
        #expect(features().contains("plan-usage-v1"))
        #expect(features().contains("prompt-speed-v1"))
        let chat = ChatCacheKey(workspace: key, chatID: "contract-chat")
        let request = CloudPromptRequest(chatId: chat.chatID, userMessageId: Self.request, agentId: .claude, speed: .fast,
                                         prompt: [.text(text: "Hello", annotations: nil)], startedAt: 1)
        wire.answer(Data(#"{"error":{"code":"prompt_speed_unavailable"}}"#.utf8), status: 503)
        let outcome = await transport.send(chat, body: try CloudPendingSend(request).body)
        #expect(features().contains("prompt-speed-v1"))
        #expect(outcome == .refused("prompt_speed_unavailable"))
        wire.answer(try JSONEncoder().encode(sample("prompts.list")))
        _ = try await transport.prompts(chat, query: .init(chatId: chat.chatID, includePayload: .omitted))
        #expect(features().contains("prompt-speed-v1"))
    }

    @Test func reviewReadsNeedTheRepository() throws {
        for id in ["gh.prReviews", "gh.prInlineReview"] {
            let answer = try sample(id)
            var fields = try #require(answer.objectValue)
            fields["authority"] = [:]
            let data = try JSONEncoder().encode(CloudJSONValue.object(fields))
            if id == "gh.prReviews" {
                #expect(throws: DecodingError.self) { try JSONDecoder().decode(CloudGithubReply<[CloudReviewEvent]>.self, from: data) }
            } else {
                #expect(throws: DecodingError.self) { try JSONDecoder().decode(CloudGithubReply<CloudReviewThreads>.self, from: data) }
            }
        }
    }

    @Test func projectReplaySendsTheOriginalBytesAndKey() async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let owner = OrganizationKey(account: account, organizationID: Self.org)
        let project = try #require(read(CloudProjectList.self, sample("projects.list")).projects.first)
        let create = project.request(bases: ["example/snapshot": "release/2.0"])
        var intent = CloudCreateIntent()
        let key = intent.key(for: create) { Self.request }
        wire.answer(Data(#"{"error":{"code":"github_cloud_access_denied","details":{"repository":"example/snapshot"}}}"#.utf8), status: 403)
        do {
            _ = try await transport.createWorkspace(owner, create, key: key)
            Issue.record("Expected a refusal")
        } catch let refusal as CloudRefusal {
            #expect(refusal.repository == "example/snapshot")
        }
        let original = try #require(wire.sent()?.httpBody)
        let saved = try JSONDecoder().decode(CloudCreateIntent.self, from: JSONEncoder().encode(intent))
        wire.answer(try JSONEncoder().encode(sample("workspaces.create")))
        _ = try await transport.createWorkspace(owner, #require(saved.request), key: #require(saved.key))
        #expect(wire.sent()?.httpBody == original)
        wire.answer(try JSONEncoder().encode(sample("workspaces.create")))
        let replay = try await transport.createWorkspace(owner, intent: saved)
        #expect(replay.unreadableSubmoduleCount == 1)
        #expect(saved.body == original && wire.sent()?.httpBody == original)
        #expect(wire.sent()?.value(forHTTPHeaderField: "Idempotency-Key") == key)
    }

    @Test func pullReplayKeepsHeadAndNamedBranchRefusal() async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let owner = OrganizationKey(account: account, organizationID: Self.org)
        let scope = NewSessionStart.Scope(organizationID: Self.org, projectID: Self.project, repository: "example/project")
        let query = try RepositoryPullRequests.openRequest(api: await transport.api, organizationID: Self.org, repository: scope.repository)
        wire.answer(Data(#"""
        {"pullRequests":[{"number":7,"title":"Test","headRepository":"example/project","headBranch":"topic","baseBranch":"main","isDraft":false}]}
        """#.utf8))
        let data = try await transport.pullRequests(query, account)
        let list = try RepositoryPullRequests.starts(data, in: scope)
        let start = NewSessionStart(scope: scope, selected: nil).choosing(try #require(list.matches("").first))
        let plan = try #require(start.plan(in: scope, allowPullRequests: true, pulls: list))
        let create = CloudWorkspaceCreateRequest(organizationId: Self.org, repository: scope.repository,
                                                 baseBranch: plan.baseBranch, projectId: Self.project, sourceBranch: plan.sourceBranch)
        var intent = CloudCreateIntent()
        let key = intent.key(for: create) { Self.request }
        wire.answer(Data(#"""
        {"error":{"code":"repository_branch_not_found","details":{"repository":"example/project","branch":"topic"}}}
        """#.utf8), status: 404)
        do {
            _ = try await transport.createWorkspace(owner, create, key: key)
            Issue.record("Expected a named branch refusal")
        } catch let refusal as CloudRefusal {
            #expect(refusal.status == 404 && refusal.code == "repository_branch_not_found")
            #expect(refusal.repository == scope.repository && refusal.branch == "topic")
        }
        let original = try #require(wire.sent()?.httpBody)
        let saved = try JSONDecoder().decode(CloudCreateIntent.self, from: JSONEncoder().encode(intent))
        wire.answer(try JSONEncoder().encode(sample("workspaces.create")))
        _ = try await transport.createWorkspace(owner, #require(saved.request), key: #require(saved.key))
        #expect(saved.request?.sourceBranch == "topic" && saved.request?.baseBranch == "main")
        #expect(wire.sent()?.httpBody == original)
        #expect(wire.sent()?.value(forHTTPHeaderField: "Idempotency-Key") == key)
    }

    @Test func onlyTheUnregisteredProjectRouteUsesLegacyRepositories() async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let owner = OrganizationKey(account: account, organizationID: Self.org)
        wire.answer(Data(#"{"error":{"code":"not_found","message":"Not found"}}"#.utf8), status: 404)
        #expect(try await transport.projects(owner) == nil)
        for status in [403, 404, 503] {
            wire.answer(Data(#"{"error":{"code":"not_found"}}"#.utf8), status: status)
            await #expect(throws: (any Error).self) { try await transport.projects(owner) }
        }
        wire.answer(Data(#"{"projects":[]}"#.utf8))
        #expect(try await transport.projects(owner)?.projects.isEmpty == true)
        wire.answer(Data(#"{"error":{"code":"github_repository_unavailable","details":{"repository":"example/snapshot"}}}"#.utf8), status: 404)
        do {
            try await transport.warm(owner, projectID: Self.project)
            Issue.record("Expected a named refusal")
        } catch let refusal as CloudRefusal {
            #expect(refusal.repository == "example/snapshot")
        }
    }

    @Test(arguments: [200, 202])
    func workspaceStopUsesTheSignedLifecycleRoute(_ status: Int) async throws {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let key = OrganizationKey(account: account, organizationID: Self.org).workspace(Self.workspace)
        wire.answer(try JSONEncoder().encode(sample("workspaces.get")), status: status)
        _ = try await transport.stopWorkspace(key)
        let request = try #require(wire.sent())
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/v1/cloud-v2/workspaces/\(Self.workspace)/stop")
        #expect(request.value(forHTTPHeaderField: "X-Zeros-Client") != nil)
        #expect(request.httpBody == nil)
    }

    @Test func theServerTestsKnowWhatThisAppSendsAndReads() async throws {
        let contract = try await CloudJSONValue.object(["version": .integer(1), "client": .string("ios"), "entries": .array(entries())])
        if ProcessInfo.processInfo.environment["UPDATE_CLIENT_CONTRACT"] == "1" {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            let text = try String(decoding: encoder.encode(contract), as: UTF8.self).replacingOccurrences(of: "\" : ", with: "\": ")
            return try Data((text + "\n").utf8).write(to: Self.committed)
        }
        let known = try resource("ServerContract", CloudJSONValue.self)
        #expect(known == contract, "Run these tests with TEST_RUNNER_UPDATE_CLIENT_CONTRACT=1 and copy ServerContract.json over ios-next.json")
    }

    private func entries() async throws -> [CloudJSONValue] {
        let wire = Wire()
        let (transport, account) = try await signedIn(wire)
        let owner = OrganizationKey(account: account, organizationID: Self.org), key = owner.workspace(Self.workspace)
        let chat = ChatCacheKey(workspace: key, chatID: "contract-chat")
        let options = SendOptions(agent: .claude, model: "contract-model", effort: "medium", permissionMode: .bypass)
        let photo = PromptAttachment(id: "1", name: "photo.png", content: .image(Data([0x89, 0x50, 0x4E, 0x47]), mimeType: "image/png"))
        let prompt = CloudPromptRequest(chatId: chat.chatID, userMessageId: Self.request, agentId: options.agent, model: options.model,
                                        effort: options.effort, permissionMode: options.permissionMode,
                                        prompt: PromptAttachment.prompt(text: "Hello", attachments: [photo]), startedAt: 1,
                                        bubble: PromptAttachment.bubble(text: "Hello", attachments: [photo]))
        let pending = try CloudPendingSend(prompt)
        var delayed = QueuedSend(pending, id: Self.request, text: "Hello", createdAt: Date())
        delayed.expectedStopCount = "0.0.0"

        func entry<Answer: Decodable>(_ id: String, _ answer: Answer.Type, sampleID: String? = nil,
                                      _ call: () async throws -> Void) async throws -> CloudJSONValue {
            let sample = try sample(sampleID ?? id)
            let missing = try unread(in: read(answer, sample))
            #expect(missing.isEmpty, "\(id): give the sample a value for what the app also reads")
            wire.answer(try JSONEncoder().encode(sample))
            try await call()
            let sent = try #require(wire.sent(), "\(id) sent nothing")
            return try .object(["id": .string(id), "response": shape(of: sample) { (try? read(answer, $0)) != nil } ?? .object([:])]
                .merging(described(sent)) { $1 })
        }

        return try await [
            entry("me", CloudMeResponse.self) { _ = try await transport.identity(for: account) },
            entry("workspaces.list", CloudWorkspaceListResponse.self) {
                _ = try await transport.workspaces(owner, query: .init(organizationId: Self.org, limit: CloudWorkspaceListQuery.pageLimit))
            },
            entry("workspaces.archived", CloudWorkspaceListResponse.self) {
                _ = try await transport.workspaces(owner, query: .init(organizationId: Self.org, archived: .only,
                                                                       limit: CloudWorkspaceListQuery.pageLimit, mine: true))
            },
            entry("workspaces.get", CloudWorkspaceResponse.self) { _ = try await transport.detail(key) },
            entry("workspaces.stop", CloudWorkspaceResponse.self, sampleID: "workspaces.get") {
                _ = try await transport.stopWorkspace(key)
            },
            entry("workspaces.create", CloudWorkspaceCreateReply.self) {
                _ = try await transport.createWorkspace(owner, .init(organizationId: Self.org, repository: "example/project",
                                                                     baseBranch: "main"), key: Self.request)
            },
            entry("workspaces.agent-options", CloudAgentOptions.self) { _ = try await transport.agentOptions(key) },
            entry("workspaces.connect", CloudBridgeTicket.self) { try await transport.openBridge(key).close() },
            entry("projects.list", CloudProjectList.self) { _ = try await transport.projects(owner) },
            entry("projects.warm", ProjectWarmReply.self) { try await transport.warm(owner, projectID: Self.project) },
            entry("organization.agents", CloudAgentConnections.self) { _ = try await transport.connections(owner) },
            entry("projects.single", CloudWorkspaceCreateReply.self, sampleID: "workspaces.create") {
                let request = CloudWorkspaceCreateRequest(organizationId: Self.org, repository: "example/project",
                                                          baseBranch: "main", projectId: Self.project)
                _ = try await transport.createWorkspace(owner, request, key: Self.request)
            },
            entry("projects.branch", CloudWorkspaceCreateReply.self, sampleID: "workspaces.create") {
                let request = CloudWorkspaceCreateRequest(organizationId: Self.org, repository: "example/project",
                                                          baseBranch: "topic", projectId: Self.project)
                _ = try await transport.createWorkspace(owner, request, key: Self.request)
            },
            entry("projects.pull", CloudWorkspaceCreateReply.self, sampleID: "workspaces.create") {
                let request = CloudWorkspaceCreateRequest(organizationId: Self.org, repository: "example/project",
                                                          baseBranch: "main", projectId: Self.project, sourceBranch: "topic")
                _ = try await transport.createWorkspace(owner, request, key: Self.request)
            },
            entry("projects.multiple", CloudWorkspaceCreateReply.self, sampleID: "workspaces.create") {
                let project = try #require(read(CloudProjectList.self, sample("projects.list")).projects.first)
                let request = project.request(bases: ["example/snapshot": "main"])
                _ = try await transport.createWorkspace(owner, request, key: Self.request)
                let sent = try #require(wire.sent()?.httpBody)
                let fields = try #require(JSONSerialization.jsonObject(with: sent) as? [String: Any])
                #expect(fields["repository"] == nil && fields["sourceBranch"] == nil && fields["baseBranch"] == nil)
                #expect(fields["projectId"] as? String == Self.project)
                #expect(fields["repositories"] as? [[String: String]] == [
                    ["repository": "example/project", "baseBranch": "main"],
                    ["repository": "example/snapshot", "baseBranch": "main"]
                ])
            },
            entry("repositories.list", RepositoryListing.self) { _ = try await transport.repositories(owner) },
            entry("repositories.icons", RepositoryIconList.self) { _ = try await transport.repositoryIcons(owner) },
            entry("repositories.branches", CloudSourceBranches.self) { _ = try await transport.branches(owner, repository: "example/project") },
            entry("prompts.send", CloudPromptReply.self) { _ = await transport.send(chat, body: pending.body) },
            entry("prompts.delayed", CloudPromptReply.self) { _ = await transport.send(chat, body: try delayed.guardedBody()) },
            entry("prompts.start", LiveTransport.WakeReply.self) { try await transport.wake(chat, count: "0.0.0", recover: false) },
            entry("prompts.recover", LiveTransport.WakeReply.self) { try await transport.wake(chat, count: "0.0.0", recover: true) },
            entry("prompts.list", CloudPromptListResponse.self) {
                _ = try await transport.prompts(chat, query: .init(chatId: chat.chatID, includePayload: .omitted))
            },
            entry("prompts.stop", CloudPromptStopReply.self) {
                _ = try await transport.stop(chat, .init(chatId: chat.chatID, throughEpoch: "0",
                                                         expectedSequence: "1", expectedUserMessageId: Self.request))
            },
            entry("history.sessions", CloudHistoryReply<CloudChatListResult>.self) { _ = try await transport.sessions(key) },
            entry("history.range", CloudHistoryReply<TranscriptRange>.self) {
                _ = try await transport.range(chat, request: .range(chatId: chat.chatID, fromIndex: 0, toIndex: CloudHistoryRequest.rangeLimit))
            },
            entry("history.since", CloudHistoryReply<CloudMessageDeltaResult>.self) { _ = try await transport.since(chat, revision: 1) },
            entry("history.prompts", CloudHistoryReply<CloudSentMessages>.self) { _ = try await transport.sentMessages(chat) },
            entry("chats.tools", CloudChatTools.self) { _ = try await transport.chatTools(chat) },
            entry("chats.rename", CloudChatEditReply.self) { _ = try await transport.editChat(chat, .rename("Example title")) },
            entry("chats.suggestTitle", CloudChatEditReply.self) { _ = try await transport.editChat(chat, .suggestTitle("Example title")) },
            entry("chats.close", CloudChatEditReply.self) { _ = try await transport.editChat(chat, .closed(true)) },
            entry("workspaces.archive", CloudWorkspaceResponse.self) {
                _ = try await transport.archiveWorkspace(key, idempotencyKey: Self.request)
            },
            entry("repositories.behavior", RepositoryPrompts.self) {
                _ = try await transport.repositoryPrompts(owner, repository: "example/project")
            },
            entry("organization.members", CloudMembers.self) { _ = try await transport.members(owner) },
            entry("gh.prGet", CloudGithubReply<CloudPullRequest>.self) {
                let _: CloudGithubReply<CloudPullRequest> = try await transport.github(key, .get(7, repository: "example/project"))
            },
            entry("gh.prChecks", CloudGithubReply<CloudPullRequestChecks>.self) {
                let _: CloudGithubReply<CloudPullRequestChecks> = try await transport.github(key, .checks(7, repository: "example/project"))
            },
            entry("gh.prCommits", CloudGithubReply<[CloudPullCommit]>.self) {
                let _: CloudGithubReply<[CloudPullCommit]> = try await transport.github(key, .commits(7, repository: "example/project"))
            },
            entry("gh.prCheckAnnotations", CloudGithubReply<CloudCheckAnnotations>.self) {
                let _: CloudGithubReply<CloudCheckAnnotations> = try await transport.github(key, .annotations(7, job: 9, repository: "example/project"))
            },
            entry("gh.prCheckLog", CloudGithubReply<CloudCheckLog>.self) {
                let _: CloudGithubReply<CloudCheckLog> = try await transport.github(key, .log(7, job: 9, repository: "example/project"))
            },
            entry("gh.prMarkReady", CloudGithubReply<CloudPullRequest>.self) {
                let example = try sample("gh.prGet")
                guard case .object(let fields) = example, case .object(var draft) = fields["result"] else {
                    throw URLError(.badServerResponse)
                }
                draft["mergedAt"] = nil
                draft["mergeQueue"] = nil
                draft["autoMerge"] = nil
                let read = try read(CloudGithubReply<CloudPullRequest>.self, .object([
                    "authority": try #require(fields["authority"]), "result": .object(draft),
                ]))
                let call = try #require(CloudGithubCall.markReady(read.result, expected: read.authority, repository: "example/project"))
                let _: CloudGithubReply<CloudPullRequest> = try await transport.github(key, call)
            },
            entry("gh.prInlineReview", CloudGithubReply<CloudReviewThreads>.self) {
                let _: CloudGithubReply<CloudReviewThreads> = try await transport.github(key, .inlineReview(7, repository: "example/project"))
            },
            entry("gh.prReviews", CloudGithubReply<[CloudReviewEvent]>.self) {
                let _: CloudGithubReply<[CloudReviewEvent]> = try await transport.github(key, .reviews(7, repository: "example/project"))
            },
        ]
    }

    // MARK: What it sends

    private func described(_ request: URLRequest) throws -> [String: CloudJSONValue] {
        func named(_ text: String) -> String { Self.names.reduce(text) { $0.replacingOccurrences(of: $1.key, with: $1.value) } }
        let url = try #require(request.url)
        var entry: [String: CloudJSONValue] = [
            "method": .string(request.httpMethod ?? "GET"),
            "path": .string(named(url.path + (url.query.map { "?" + $0 } ?? ""))),
        ]
        var headers = (request.allHTTPHeaderFields ?? [:]).filter { $0.key.lowercased().hasPrefix("x-zeros-") }.mapValues { CloudJSONValue.string($0) }
        // The ticket's own key is a new one each time.
        if request.value(forHTTPHeaderField: "Idempotency-Key") != nil { headers["Idempotency-Key"] = .string("{requestId}") }
        entry["headers"] = .object(headers)
        if let body = request.httpBody {
            #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
            let value = try JSONDecoder().decode(CloudJSONValue.self, from: body)
            entry["body"] = value.mapStrings(named)
        }
        return entry
    }

    private func signedIn(_ wire: Wire) async throws -> (LiveTransport, ChatCacheKey.Account) {
        let config = NativeAuthConfig(channel: .alpha, version: "0.1.0", clientID: wire.client)
        let auth = AuthSession.scripted(config: config, send: { try wire.respond($0) }, signedOut: {})
        wire.answer(try JSONEncoder().encode(sample("me")))
        let state = try #require(URLComponents(url: await auth.begin(), resolvingAgainstBaseURL: false)?.queryItems?
            .first { $0.name == "state" }?.value)
        let me = try await auth.complete(#require(URL(string: config.scheme + "://auth/callback#code=contract&state=" + state)))
        return (LiveTransport(config: config, auth: auth) { _ in }, .init(environment: config.environment, accountID: me.user.id))
    }

    // MARK: What it reads

    private func sample(_ id: String) throws -> CloudJSONValue {
        try #require(resource("ServerAnswers", [String: CloudJSONValue].self)[id], "ServerAnswers.json has no \(id)")
    }

    private func resource<Value: Decodable>(_ name: String, _ type: Value.Type) throws -> Value {
        let url = try #require(Bundle(for: Wire.self).url(forResource: name, withExtension: "json"))
        return try JSONDecoder().decode(type, from: Data(contentsOf: url))
    }

    private func read<Answer: Decodable>(_ type: Answer.Type, _ value: CloudJSONValue) throws -> Answer {
        try JSONDecoder().decode(type, from: JSONEncoder().encode(value))
    }

    /// The optional values the app would read that this answer leaves out.
    private func unread(in value: Any, at path: String = "") -> [String] {
        let mirror = Mirror(reflecting: value)
        if mirror.displayStyle == .optional {
            return mirror.children.first.map { unread(in: $0.value, at: path) } ?? [path]
        }
        return mirror.children.flatMap { unread(in: $0.value, at: path + "." + ($0.label ?? "")) }
    }

    /// The JSON Schema of what `reads` accepts, found by changing one value of an answer at a time. Nil when it accepts
    /// anything there.
    private func shape(of value: CloudJSONValue, reads: (CloudJSONValue) -> Bool) -> CloudJSONValue? {
        let others: [CloudJSONValue] = [.string("?"), .integer(7), .number(1.5), .bool(true), .array([.array([])]), .object(["?": .null])]
        guard !(others + [.null]).allSatisfy(reads) else { return nil }
        var schema: [String: CloudJSONValue]
        switch value {
        case .object(let fields):
            var properties: [String: CloudJSONValue] = [:], required: [CloudJSONValue] = []
            for (name, field) in fields.sorted(by: { $0.key < $1.key }) {
                func with(_ new: CloudJSONValue?) -> CloudJSONValue {
                    var changed = fields
                    changed[name] = new
                    return .object(changed)
                }
                let needed = !reads(with(nil))
                if let part = shape(of: field, reads: { reads(with($0)) }) { properties[name] = part } else if !needed { continue }
                if needed { required.append(.string(name)) }
            }
            schema = ["type": .string("object"), "properties": .object(properties), "required": .array(required)]
        case .array(let items):
            schema = ["type": .string("array")]
            let parts = items.compactMap { item in shape(of: item) { reads(.array([$0])) } }
            if let part = parts.first { schema["items"] = parts.allSatisfy { $0 == part } ? part : .object(["anyOf": .array(parts)]) }
        case .string(let text): schema = reads(.string("?")) ? ["type": .string("string")] : ["const": .string(text)]
        case .integer, .number: schema = ["type": .string(reads(.number(1.5)) ? "number" : "integer")]
        case .bool: schema = ["type": .string("boolean")]
        case .null: return nil
        }
        return reads(.null) ? .object(["anyOf": .array([.object(schema), .object(["type": .string("null")])])]) : .object(schema)
    }
}

private extension CloudJSONValue {
    func mapStrings(_ change: (String) -> String) -> CloudJSONValue {
        switch self {
        case .string(let text): .string(change(text))
        case .array(let items): .array(items.map { $0.mapStrings(change) })
        case .object(let fields): .object(fields.mapValues { $0.mapStrings(change) })
        default: self
        }
    }
}

/// Answers sign-in as the provider does, and any other request with the answer set last.
private final class Wire: Sendable {
    let client = UUID().uuidString
    private struct State { var answer = Data(), status = 200, sent: URLRequest? }
    private let state = OSAllocatedUnfairLock(initialState: State())

    func answer(_ data: Data, status: Int = 200) { state.withLock { $0 = State(answer: data, status: status) } }
    func pull(head: String, base: String) {
        answer(Data(#"""
        {"authority":{"repository":"org/api"},"result":{"number":7,"state":"ready","headSha":"\#(head)","baseSha":"\#(base)","checks":[]}}
        """#.utf8))
    }
    func sent() -> URLRequest? { state.withLock { $0.sent } }

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try #require(request.url)
        let ok = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
        guard url.path == "/user_management/authenticate" else {
            let reply = state.withLock { $0.sent = request; return $0 }
            guard reply.status != 0 else { throw URLError(.timedOut) }
            return (reply.answer, try #require(HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: nil, headerFields: nil)))
        }
        let subject = UUID().uuidString
        let claims = try JSONSerialization.data(withJSONObject: [
            "sub": subject, "sid": UUID().uuidString, "client_id": client, "exp": Date().addingTimeInterval(3600).timeIntervalSince1970,
        ] as [String: Any]).base64EncodedString().replacingOccurrences(of: "=", with: "")
        return try (JSONSerialization.data(withJSONObject: [
            "access_token": "a.\(claims).b", "refresh_token": UUID().uuidString,
            "user": ["id": subject, "email": "ada@example.invalid", "email_verified": true] as [String: Any],
        ] as [String: Any]), ok)
    }
}
