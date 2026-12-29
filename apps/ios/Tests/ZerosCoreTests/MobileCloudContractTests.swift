import Foundation
import Testing
import ZerosCore

struct MobileCloudContractTests {
    private let org = "22222222-2222-4222-8222-222222222222"

    @Test func filteredWorkspacePagesKeepScopeAndOptInOnlyToSharing() throws {
        let first = CloudWorkspaceListQuery(organizationId: org)
        let archived = CloudWorkspaceListQuery(organizationId: org, archived: .only, limit: 12, mine: true)
        let page = try fixture("workspaces-list-shared-page", as: CloudWorkspaceListResponse.self)
        let next = try #require(archived.continuation(after: page))
        #expect(next.queryItems == [
            URLQueryItem(name: "organizationId", value: org), URLQueryItem(name: "archived", value: "only"),
            URLQueryItem(name: "limit", value: "12"), URLQueryItem(name: "cursor", value: page.nextCursor),
            URLQueryItem(name: "mine", value: "1"),
        ])
        #expect(first.archived == .exclude && first.limit == 50 && first.cursor == nil && !first.mine)
        let wire = try JSONDecoder().decode([String: CloudJSONValue].self, from: JSONEncoder().encode(next))
        #expect(wire["mine"] == .string("1"))
        #expect(page.teamSharing == 1)
        #expect(archived.continuation(after: try fixture("workspaces-list-empty-response", as: CloudWorkspaceListResponse.self)) == nil)
        let endpoint = try #require(URL(string: "https://example.test/v1/cloud-v2/workspaces"))
        // Reading the chat's messages also asks why one ended.
        let title = "workspace-title-code-points"
        for (request, features) in try [
            (next.request(to: endpoint), title),
            (CloudPromptListQuery(chatId: "chat-42").request(to: endpoint),
             title + ", prompt-start-failed-v1, prompt-cancel-cause-v1, prompt-begun-v1, prompt-wake-v1, prompt-stopper-v1, prompt-speed-v1"),
        ] {
            #expect(request.value(forHTTPHeaderField: "X-Zeros-Team-Sharing") == "1")
            #expect(request.value(forHTTPHeaderField: "X-Zeros-Client-Features") == features)
            #expect(request.value(forHTTPHeaderField: "X-Zeros-Team-Ownership") == nil)
            #expect(request.value(forHTTPHeaderField: "X-Zeros-Chat-Cache") == nil)
        }
        let requestURL = try #require(next.request(to: endpoint).url)
        #expect(URLComponents(url: requestURL, resolvingAgainstBaseURL: false)?.queryItems == next.queryItems)
    }

    @Test func noWakeTimeNullAndATimeStayApartAlsoWhenSaved() throws {
        let page = try fixture("workspaces-list-response", as: CloudWorkspaceListResponse.self)
        var row = try JSONDecoder().decode([String: CloudJSONValue].self, from: JSONEncoder().encode(#require(page.workspaces.first)))
        #expect(row["wakesOnUseUntil"] == nil)
        for (sent, read) in [(nil, nil), (.null, .never), (.string("2026-01-01T00:10:00.000Z"), .until("2026-01-01T00:10:00.000Z"))]
            as [(CloudJSONValue?, CloudWakesOnUse?)] {
            row["wakesOnUseUntil"] = sent
            let document = try JSONDecoder().decode(CloudWorkspaceDocument.self, from: JSONEncoder().encode(row))
            #expect(document.wakesOnUseUntil == read)
            let saved = try JSONDecoder().decode(CloudWorkspaceDocument.self, from: JSONEncoder().encode(document))
            #expect(saved.wakesOnUseUntil == read)
        }
    }

    @Test func sharedActionsFollowPermissionsNotRole() throws {
        let page = try fixture("workspaces-list-shared-page", as: CloudWorkspaceListResponse.self)
        let admin = try #require(page.workspaces.first)
        let writer = try #require(page.workspaces.last)
        #expect(admin.viewerRole == .known(.admin))
        #expect(admin.readOnly == true && admin.canExecute == nil && admin.canManage == true)
        #expect(admin.access(for: "viewer") == .available(execute: false, manage: true))
        #expect(writer.viewerRole == .known(.admin))
        #expect(writer.access(for: "viewer") == .available(execute: true, manage: true))
        let personal = try #require(try fixture("workspaces-list-response", as: CloudWorkspaceListResponse.self).workspaces.first)
        #expect(personal.access(for: try #require(personal.creatorUserId)) == .available(execute: true, manage: true))
        #expect(personal.access(for: "other") == .available(execute: false, manage: false))
    }

    @Test func personalFallbackFiltersTheUnpagedCreatorReply() throws {
        let page = try fixture("workspaces-list-personal-archived", as: CloudWorkspaceListResponse.self)
        #expect(CloudWorkspaceListQuery(organizationId: org).workspaces(in: page).isEmpty)
        let archived = CloudWorkspaceListQuery(organizationId: org, archived: .only)
        #expect(archived.workspaces(in: page).count == 1)
        #expect(archived.continuation(after: page) == nil)
    }

    @Test func literalPlusInChatIDIsNotASpaceOnTheServer() throws {
        let endpoint = try #require(URL(string: "https://example.test/prompts"))
        let request = try CloudPromptListQuery(chatId: "C++").request(to: endpoint)
        #expect(request.url?.query?.contains("chatId=C%2B%2B") == true)
    }

    @Test func ownershipRefusalBlocksActionsButNotReadableHistory() throws {
        let refusal = try error("team_ownership_required")
        let state = try #require(refusal.workspaceAccess(status: 409))
        #expect(state == .unavailableInThisVersion)
        #expect(!state.allowsExecution && !state.allowsManagement && !state.allowsRetry)
        let unnamed = try fixture("history-messages-window-unnamed", as: CloudHistoryReply<CloudMessageWindowResult>.self)
        #expect(unnamed.workspace == nil && unnamed.result.messages.first?.msgId == "message-100")
    }

    @Test func everyoneInChatPagesCannotMixQueueRevisions() throws {
        let first = try fixture("prompts-get-new-values-page", as: CloudPromptListResponse.self)
        let last = try decode(CloudPromptListResponse.self, #"{"epoch":"4","queueRevision":6,"items":[],"nextAfter":null}"#)
        let changed = try decode(CloudPromptListResponse.self, #"{"epoch":"4","queueRevision":7,"items":[],"nextAfter":null}"#)
        var pages = CloudChatPromptPages(first)
        #expect(throws: CloudPromptPagingError.queueChanged) { try pages.append(changed) }
        #expect(pages.nextAfter == "7" && pages.everyoneInChat.count == 1)
        try pages.append(last)
        #expect(pages.nextAfter == nil && pages.everyoneInChat.count == 1)
    }

    // Both a stale Stop and a Stop applied in this transaction can return the exact same 200.
    @Test(arguments: ["8", "9"])
    func staleOrAppliedStopObservesEpochAdvancement(sent: String) throws {
        let request = CloudPromptStopRequest(chatId: "chat", throughEpoch: sent)
        let reply = try decode(CloudPromptStopReply.self, #"{"chatId":"chat","epoch":"10"}"#)
        #expect(request.outcome(for: reply) == .epochAdvanced)
    }

    @Test func aStopPreservesTheTargetAndTheStoppingMember() throws {
        let request = try decode(CloudPromptStopRequest.self, #"{"chatId":"chat","throughEpoch":"3","expectedSequence":"18","expectedUserMessageId":"target"}"#)
        let sent = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(request))
        #expect(sent["expectedSequence"] == "18" && sent["expectedUserMessageId"] == "target")
        let status = try decode(CloudPromptStatus.self, #"""
        {"receipt":{"workspaceId":"w","chatId":"chat","userMessageId":"target","sequence":"18","epoch":"3",
         "acceptedAt":"2026-01-01T00:00:00.000Z","workspaceState":"running"},"state":"cancelled","cancelRequested":true,
         "cancelCause":"user","stoppedByUserId":"member","payload":null}
        """#)
        let kept = try JSONDecoder().decode([String: CloudJSONValue].self, from: JSONEncoder().encode(status))
        #expect(kept["stoppedByUserId"] == .string("member"))
    }

    @Test func anUnrecognizedStopCannotAuthorizeAHistoryReset() throws {
        let request = CloudPromptStopRequest(chatId: "chat", throughEpoch: "1", expectedSequence: "2", expectedUserMessageId: "msg")
        let reply = try decode(CloudPromptStopReply.self, #"{"chatId":"chat","epoch":"1","result":"new_result"}"#)
        #expect(request.outcome(for: reply) == .newerTurn)
    }

    @Test func futureEpochConflictRequiresRereadAndAnotherTap() throws {
        #expect(try error("prompt_epoch_changed").stopOutcome(status: 409) == .readEpochAndOfferStop)
        let request = CloudPromptStopRequest(chatId: "chat", throughEpoch: "9")
        let unchanged = try decode(CloudPromptStopReply.self, #"{"chatId":"chat","epoch":"9"}"#)
        #expect(request.outcome(for: unchanged) == .readEpochAndOfferStop)
    }

    @Test func pendingSendReplaysPersistedBytesAndOriginalMilliseconds() throws {
        let original = try fixture("prompts-post-request", as: CloudPromptRequest.self)
        let pending = try CloudPendingSend(original)
        let saved = try JSONEncoder().encode(pending)
        let restored = try JSONDecoder().decode(CloudPendingSend.self, from: saved)
        let endpoint = try #require(URL(string: "https://example.test/prompts"))
        let replay = restored.request(to: endpoint)
        #expect(replay.httpMethod == "POST")
        #expect(replay.httpBody == pending.body)
        #expect(replay.value(forHTTPHeaderField: "Idempotency-Key") == nil)
        let decoded = try JSONDecoder().decode(CloudPromptRequest.self, from: #require(replay.httpBody))
        #expect(decoded.startedAt == 1_790_000_000_000 && decoded.userMessageId == original.userMessageId)
    }

    @Test func speedTravelsWithTheMessageAndItsUploads() throws {
        let draft = WaitingUpload(target: .message, text: ComposerText("Hello"), items: [], agent: .claude, model: "opus",
                                  effort: nil, speed: .fast, permissionMode: nil, preamble: nil)
        let saved = try JSONDecoder().decode(WaitingUpload.self, from: JSONEncoder().encode(draft))
        let message = CloudPromptRequest(chatId: "chat", userMessageId: "one", agentId: saved.agent, model: saved.model,
                                         speed: saved.speed, prompt: [.text(text: "Hello", annotations: nil)], startedAt: 1)
        let pending = try CloudPendingSend(message.steering.renamed("two", startedAt: 2))
        let sent = try pending.request(to: #require(URL(string: "https://example.test/prompts")))
        #expect(sent.value(forHTTPHeaderField: "X-Zeros-Client-Features") == "workspace-title-code-points, prompt-speed-v1")
        let fields = try JSONSerialization.jsonObject(with: pending.body) as? [String: Any]
        #expect(fields?["speed"] as? String == "fast")
        #expect(CloudSendOutcome(status: 503, code: "prompt_speed_unavailable") == .refused("prompt_speed_unavailable"))
    }

    private func prompt(chat: String = "chat", message: String = "message", review: String? = nil,
                        count: Int = 1, priority: Double = 0, startedAt: Int = 1_790_000_000_000) -> CloudPromptRequest {
        CloudPromptRequest(chatId: chat, userMessageId: message, agentId: .codex,
                           planReview: review.map { CloudPromptPlanReview(id: $0, decision: .approve) },
                           prompt: Array(repeating: .text(text: "hello", annotations: .init(priority: priority)), count: count),
                           startedAt: startedAt)
    }

    @Test(arguments: ["", "cloud:reserved", "cloud:\u{0301}x", "a\u{001F}b", String(repeating: "😀", count: 129)])
    func invalidIdentityCannotBecomePending(id: String) {
        #expect(throws: CloudPromptValidationError.chatId) { try CloudPendingSend(prompt(chat: id)) }
        #expect(throws: CloudPromptValidationError.userMessageId) { try CloudPendingSend(prompt(message: id)) }
    }

    @Test func sendValidationBoundaries() throws {
        #expect(throws: CloudPromptValidationError.planReviewID) { try CloudPendingSend(prompt(review: "bad-id")) }
        #expect(throws: CloudPromptValidationError.planReviewID) { try CloudPendingSend(prompt(review: org + "\u{0}x")) }
        for count in [0, 257] {
            #expect(throws: CloudPromptValidationError.promptCount) { try CloudPendingSend(prompt(count: count)) }
        }
        for priority in [-0.01, 1.01] {
            #expect(throws: CloudPromptValidationError.annotationPriority) { try CloudPendingSend(prompt(priority: priority)) }
        }
        #expect(throws: CloudPromptValidationError.startedAt) { try CloudPendingSend(prompt(startedAt: -1)) }
        _ = try CloudPendingSend(prompt(chat: String(repeating: "😀", count: 128), review: org, count: 256, priority: 1))
    }

    @Test func responseOnlyResourceVariantRoundTrips() throws {
        let json = #"{"uri":"example:map","tiles":[1,2]}"#
        let stored = try decode(CloudStoredPromptResource.self, json)
        guard case .unknown(let fields) = stored else { Issue.record("Expected the opaque resource"); return }
        #expect(fields["tiles"] == .array([.integer(1), .integer(2)]))
        #expect(try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(stored)) == decode(CloudJSONValue.self, json))
        #expect(throws: DecodingError.self) { try decode(CloudPromptResource.self, json) }
    }

    @Test(arguments: [
        ("prompt_conflict", CloudErrorCode.promptConflict), ("prompt_outbox_full", .promptOutboxFull),
        ("conversation_deleted", .conversationDeleted), ("queue_changed", .queueChanged),
        ("prompt_epoch_changed", .promptEpochChanged), ("workspace_unavailable", .workspaceUnavailable),
        ("team_ownership_required", .teamOwnershipRequired), ("idempotency_conflict", .idempotencyConflict),
        ("session_busy", .sessionBusy), ("worker_update_required", .workerUpdateRequired),
    ])
    func knownErrorsPreserveCode(raw: String, code: CloudErrorCode) throws {
        #expect(try error(raw).error.code == .known(code))
    }

    @Test func optionalErrorMessageUnknownCodeAndReplayStatuses() throws {
        let tooLarge = try error("payload_too_large")
        #expect(tooLarge.error.message == nil && tooLarge.error.code == .known(.payloadTooLarge))
        let future = try decode(CloudErrorResponse.self, #"{"error":{"code":"future","message":"detail"}}"#)
        #expect(future.error.code == .unknown("future") && future.error.message == "detail")
        #expect(CloudMutationResult(promptSendStatus: 200) == .replay)
        #expect(CloudMutationResult(promptSendStatus: 201) == .accepted)
        #expect(CloudMutationResult(workspaceLifecycleStatus: 200) == .unchanged)
        #expect(CloudMutationResult(workspaceLifecycleStatus: 202) == .accepted)
        #expect(CloudMutationResult(promptSendStatus: 202) == nil)
        #expect(CloudMutationResult(workspaceLifecycleStatus: 201) == nil)
    }

    private func error(_ code: String) throws -> CloudErrorResponse {
        try decode(CloudErrorResponse.self, #"{"error":{"code":"\#(code)"}}"#)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    private func fixture<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode(type, from: Data(contentsOf: url))
    }
}
