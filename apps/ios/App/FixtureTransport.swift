#if DEBUG
import Foundation
import Synchronization
import ZerosCore

actor FixtureTransport: ShellTransport {
    @MainActor static let shareProbe = ProcessInfo.processInfo.arguments.contains("-fixture-share") ? TransferProbe() : nil
    nonisolated let chatEvents = AsyncStream<AccountStreamEffect>.makeStream()
    private static let workingAfterSend = ProcessInfo.processInfo.arguments.contains("-fixture-working-after-send")
    private static let compacting = ProcessInfo.processInfo.arguments.contains("-fixture-compacting")

    /// Typing the next message releases the write, even if the request hasn't started yet.
    static let uploadAfterNext = ProcessInfo.processInfo.arguments.contains("-fixture-upload-after-next")
    static let stopDuringUpload = ProcessInfo.processInfo.arguments.contains("-fixture-stop-during-upload")
    static let uploadStopped = Mutex(false)
    static let resumeFile = ProcessInfo.processInfo.arguments.contains("-fixture-resume-file")
    static let away = Mutex(false)
    static let uploadGate = AsyncStream<Void>.makeStream()
    static let missingPhoto = ProcessInfo.processInfo.arguments.contains("-fixture-missing-photo")
    static let photoGate = AsyncStream<Void>.makeStream()
    static let pickedPhoto = ProcessInfo.processInfo.arguments.contains("-fixture-full-picked")
    static let fullPhoto = pickedPhoto || ProcessInfo.processInfo.arguments.contains("-fixture-full-photo")
    static let photoWriteFails = Mutex(fullPhoto)
    static let fullDisk = Mutex(ProcessInfo.processInfo.arguments.contains("-fixture-full-disk"))

    var projectScenario = FixtureTransport.projectExample
    var projectReads = 0
    var projectWarms = 0
    private var legacyReads = 0
    var projectGate: AsyncStream<Void>?
    var projectAttempts: [(CloudWorkspaceCreateRequest, String)] = []
    var listScenario = FixtureTransport.listExample
    private var newChatFiles: Bool { listScenario == "new-chat-files" }
    var listsAfterSend = 0
    var markedReady = false
    var listNames: [String: String] = [:]
    static let account = ChatCacheKey.Account(environment: openingCache ?? countEnvironment, accountID: "11111111-1111-4111-8111-111111111111")
    private let organizationID = "22222222-2222-4222-8222-222222222222"
    private let emptyID = "33333333-3333-4333-8333-333333333333"
    /// An organization with cloud workspaces turned off.
    private let localOnlyID = "66666666-6666-4666-8666-666666666666"
    private let workspaceID = "44444444-4444-4444-8444-444444444444"

    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse {
        guard account == Self.account else { throw ShellError.mismatchedOwner }
        identityReads += 1
        let removed = Self.accessRemoved && identityReads > 1, none = Self.noOrganization
        let change = projectMembership(after: identityReads)
        guard removed || none || Self.viewOnly || change != nil,
              let url = Bundle.main.url(forResource: "FixtureIdentity", withExtension: "json"),
              var me = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any],
              let organizations = me["organizations"] as? [[String: Any]] else { return try decode("FixtureIdentity") }
        me["organizations"] = organizations.filter { !none && (!removed || $0["id"] as? String != organizationID) }.map {
            if let change, $0["id"] as? String == organizationID { return $0.merging(change) { $1 } }
            return Self.viewOnly ? $0.merging(["seat": "free"]) { $1 } : $0
        }
        return try decode(me)
    }

    /// `-fixture-view-only`: you have no Pro seat, as on the Home board's View only.
    static let quoteBack = ProcessInfo.processInfo.arguments.contains("-fixture-quote-back")
    static let viewOnly = ProcessInfo.processInfo.arguments.contains("-fixture-view-only")
    /// `-fixture-unreachable`: Home's list never comes, as on the board's Couldn't load.
    static let unreachable = ProcessInfo.processInfo.arguments.contains("-fixture-unreachable")
    /// `-fixture-stale`: once Home shows, the next read of its list gets no answer, as on the board's Not up to date. The
    /// one after that does.
    private var staleReads = ProcessInfo.processInfo.arguments.contains("-fixture-stale") ? 1 : 0
    private var firstList: Date?
    /// `-fixture-slow-list`, `-fixture-slow-switch` and `-fixture-slow-refresh`: Home's first list, another
    /// organization's list or every later list stays on its way until the app ends, as on the Home board's Loading for
    /// the first time, Switching and Pull to refresh: loading.
    private static let slow = Set(ProcessInfo.processInfo.arguments)

    private func staysOnItsWay(_ owner: OrganizationKey) -> Bool {
        if Self.slow.contains("-fixture-slow-list") { return true }
        if Self.slow.contains("-fixture-slow-switch") { return owner.organizationID != organizationID }
        return Self.slow.contains("-fixture-slow-refresh") && isLaterList
    }

    /// Home opens with more than one read: those of its first second belong to the first list.
    private var isLaterList: Bool { firstList.map { Date().timeIntervalSince($0) > 1 } ?? false }

    /// `-fixture-access-removed`: the example organization's access ends as the app opens it. Its list answers 404
    /// as the server's does, and every read of the account after the first leaves it out.
    static let accessRemoved = ProcessInfo.processInfo.arguments.contains("-fixture-access-removed")
    private var identityReads = 0
    /// `-fixture-no-organization`: a new account, before it has an organization.
    static let noOrganization = ProcessInfo.processInfo.arguments.contains("-fixture-no-organization")

    private let personalID = "55555555-5555-4555-8555-555555555555"
    static let teamLinkID = "77777777-7777-4777-8777-777777777777"
    static let refusedLinkID = "88888888-8888-4888-8888-888888888888"
    static let archivedID = "22222222-aaaa-4222-8222-222222222222"
    /// The one fixture workspace you can send to.
    static let writableID = "33333333-aaaa-4333-8333-333333333333"
    /// With `-fixture-workspace-removed`: access to that workspace has ended.
    static let gone = Mutex(false)

    private func rows(_ owner: OrganizationKey) throws -> [[String: Any]] {
        guard owner.account == Self.account else { throw ShellError.mismatchedOwner }
        if owner.organizationID == emptyID || owner.organizationID == localOnlyID { return [] }
        let page: CloudWorkspaceListResponse = try decode("FixtureWorkspaces")
        guard let sample = page.workspaces.first,
              let template = try JSONSerialization.jsonObject(with: JSONEncoder().encode(sample)) as? [String: Any]
        else { throw ShellError.missingFixture }
        if owner.organizationID == personalID {
            return (1...200).map { index in
                var row = template
                row["organizationId"] = personalID
                row["id"] = String(format: "50000000-0000-4000-8000-%012d", index)
                row["name"] = "Personal workspace \(index)"
                row["viewerRole"] = nil
                row["archivedAt"] = index.isMultiple(of: 2) ? sample.createdAt : nil
                return row
            }
        }
        guard owner.organizationID == organizationID else { throw ShellError.mismatchedOwner }
        var shared = template
        shared["id"] = "66666666-6666-4666-8666-666666666666"
        shared["name"] = "Shared workspace"
        shared["viewerRole"] = "member"
        shared["creatorUserId"] = "11111111-aaaa-4111-8111-111111111111"
        shared["createdAt"] = "2025-12-01T00:00:00.000Z"
        shared["activeAt"] = sample.createdAt
        var revisited = template
        revisited["id"] = Self.writableID
        revisited["readOnly"] = false
        if let trouble = FixtureTrouble.chosen { trouble.configure(&revisited) }
        if Self.uploadAfterNext { revisited["chatEdits"] = 1 }
        if Self.sharedActor != nil {
            revisited["teamWriting"] = 1
            revisited["canExecute"] = true
        }
        if ProcessInfo.processInfo.arguments.contains("-fixture-review-retry") { revisited["github"] = nil }
        // Awake, as the chat boards draw it; `-fixture-asleep` shows the Send board's sleeping workspace.
        revisited["state"] = Self.asleep && !started ? "stopped" : "running"
        // `-fixture-wake-button`: it slept for long, so only the button wakes it.
        if ProcessInfo.processInfo.arguments.contains("-fixture-wake-button") { revisited["wakesOnUseUntil"] = NSNull() }
        revisited["name"] = "Recently revisited"
        revisited["createdAt"] = "2025-09-01T00:00:00.000Z"
        revisited["activeAt"] = "2026-02-01T00:00:00.000Z"
        if Self.changeCount || Self.pullCase != nil { revisited["github"] = nil }
        if Self.pullCase == "several" {
            revisited["repositories"] = ["project", "web"].map { name in
                ["repository": "example/\(name)", "checkoutPath": "/workspace/\(name)", "branch": "zeros/shared", "baseBranch": "main"]
            }
        }
        listWorkspace(&revisited)
        if listScenario == "waiting-error" {
            revisited["lostWork"] = ["restored": "backup", "stoppedAt": "2026-12-24T10:00:00.000Z"]
        }
        var archived = template
        archived["id"] = Self.archivedID
        archived["name"] = "Archived workspace"
        archived["createdAt"] = "2025-11-01T00:00:00.000Z"
        archived["archivedAt"] = sample.createdAt
        var viewer = template
        if viewerAsk { viewer["state"] = "running" }
        return [viewer, shared, archived] + (Self.gone.withLock { $0 } ? [] : [revisited]) + created + (Self.lists ? try Self.listRows(sample) : [])
    }

    /// `-fixture-lists`: the Home board's rows in two repositories, dated from the real clock so their times read as on
    /// the board. Two agents work, one waits for you, one workspace has a pull request open, one sleeps, one failed and
    /// one is idle.
    static let lists = ProcessInfo.processInfo.arguments.contains("-fixture-lists")
    static let asleep = ProcessInfo.processInfo.arguments.contains("-fixture-asleep")
    static var sharedActor: String? {
        if slow.contains("-fixture-my-turn") { return account.accountID }
        if slow.contains("-fixture-their-turn") { return "99999999-9999-4999-8999-999999999999" }
        return nil
    }
    /// `-fixture-slow-create`: a new workspace stays on its way until the app ends, as on the New workspace board's
    /// Creating frame, so that frame can't finish before it is drawn.
    static let slowCreate = ProcessInfo.processInfo.arguments.contains("-fixture-slow-create")
    /// `-fixture-create-unreachable`: the first try to make a workspace gets no answer, as on the board's Couldn't
    /// create frame; Retry makes it.
    static let createUnreachable = ProcessInfo.processInfo.arguments.contains("-fixture-create-unreachable")
    static let listWorkingIDs = ["70000000-0000-4000-8000-000000000001", "70000000-0000-4000-8000-000000000002"]
    /// The agent that asks you something, as the account stream would say.
    static let listWaitingID = "70000000-0000-4000-8000-000000000003"

    private nonisolated static func listRows(_ sample: CloudWorkspaceDocument) throws -> [[String: Any]] {
        guard let template = try JSONSerialization.jsonObject(with: JSONEncoder().encode(sample)) as? [String: Any]
        else { throw ShellError.missingFixture }
        let rows: [(String, String, String, Double, String?)] = [
            ("Parity executor", "example/project", "parity", 3, nil),
            ("iOS native redesign", "example/notes", "native", 12, nil),
            ("iOS app coordinator", "example/project", "coordinator", 1, nil),
            ("Palette export", "example/notes", "palette", 180, "failed"),
            ("Bedrock PR review", "example/project", "bedrock", 300, "stopped"),
            ("Claude context size", "example/project", "context-size", 60, nil),
            ("Docs cleanup", "example/project", "docs", 5 * 24 * 60, nil),
        ]
        return rows.enumerated().map { index, item in
            var row = template
            row["id"] = String(format: "70000000-0000-4000-8000-%012d", index + 1)
            row["name"] = item.0
            row["repository"] = item.1
            row["branch"] = "zeros/" + item.2
            // Claude context size has its pull request open, as on the board.
            let pull: [String: Any] = ["repositoryId": item.1, "baseBranch": "main", "prNumber": 41, "prState": "ready",
                                       "prUrl": "https://example.invalid/pull/41"]
            row["github"] = item.2 == "context-size" ? pull : nil
            // Yours to run, so a working row can be swiped to Stop.
            row["readOnly"] = false
            // A teammate's workspace that you follow, among your own.
            let theirs = item.2 == "bedrock"
            row["creatorUserId"] = theirs ? "11111111-aaaa-4111-8111-111111111111" : sample.creatorUserId
            row["viewerRole"] = theirs ? "member" : "creator"
            row["following"] = theirs
            row["state"] = item.4 ?? "running"
            let when = Date().addingTimeInterval(-item.3 * 60).formatted(.iso8601)
            row["createdAt"] = when
            row["activeAt"] = when
            return row
        }
    }

    /// Workspaces made by createWorkspace, newest first, by key.
    private var created: [[String: Any]] = []
    private var createKeys: [String: String] = [:]
    private var createTries = 0

    /// With `-fixture-lists` the first repository has a picture and the second one of the Mac picker's icons.
    func repositoryIcons(_ owner: OrganizationKey) throws -> RepositoryIconList {
        let picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFUlEQVR42mP4XxW5YfJTBiB26fwPADcvB+9mZ8Q6AAAAAElFTkSuQmCC"
        if owner.account == Self.account, owner.organizationID == organizationID,
           projectScenario == "many" || projectScenario == "denied" {
            return try decode(["icons": [["repository": "Example/docs", "icon": ["kind": "upload", "dataUrl": picture]]],
                               "canEdit": false])
        }
        let icons: [[String: Any]] = [
            ["repository": "Example/project", "icon": ["kind": "upload", "dataUrl": picture]],
            ["repository": "example/notes", "icon": ["kind": "lucide", "value": "rocket"]],
        ]
        return try decode(["icons": Self.lists ? icons : [], "canEdit": false])
    }

    func accountPicture(_ account: String) -> RepositoryPicture? { nil }

    private var starts = NewSessionStartFixture()
    var startCheckouts: [String: [String: StartFixtureCheckout]] = [:]
    /// Repositories renamed on GitHub since they joined their project: a workspace's detail has the new name, and GitHub's
    /// number once its checkout is reported.
    private var renames: [String: (name: String, number: String?)] = [:]
    func rename(_ repository: String, to name: String, number: String?) { renames[repository] = (name, number) }
    private(set) var startAttempts: [(CloudWorkspaceCreateRequest, String)] = []
    private var branchAnswer: (@Sendable () async throws -> [CloudSourceBranches.Branch])?

    func replyToBranches(_ read: @escaping @Sendable () async throws -> [CloudSourceBranches.Branch]) {
        branchAnswer = read
    }

    func pullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data {
        if ProcessInfo.processInfo.arguments.contains("-fixture-pill-open") { return try await pillPullRequests(request, account) }
        let repository = request.url?.path.hasSuffix("/example/docs/pulls") == true ? "example/docs" : "example/project"
        let expected = try RepositoryPullRequests.openRequest(api: api, organizationID: organizationID, repository: repository)
        guard account == Self.account, request.httpMethod == "GET", request.url == expected.url else {
            throw ShellError.mismatchedOwner
        }
        if (projectScenario == "unconfirmedPull" && !startAttempts.isEmpty)
            || (projectScenario == "unconfirmedReplay" && startAttempts.count > 1) {
            projectScenario = "first"
            throw URLError(.networkConnectionLost)
        }
        if projectScenario == "closedPull"
            || (projectScenario == "closingPull" && startAttempts.count > 1)
            || (["closedAfterCreate", "closedDenied"].contains(projectScenario ?? "") && !startAttempts.isEmpty) {
            return Data(#"{"pullRequests":[]}"#.utf8)
        }
        return try starts.pulls(repository: repository)
    }

    func branches(_ owner: OrganizationKey, repository: String) async throws -> [CloudSourceBranches.Branch] {
        guard owner.account == Self.account, owner.organizationID == organizationID else { throw ShellError.mismatchedOwner }
        if projectScenario != nil {
            return [.init(name: "main", isDefault: true), .init(name: "develop", isDefault: false),
                    .init(name: "release/2.0", isDefault: false)]
        }
        guard repository == "example/project" else { throw CloudRefusal(status: 404, code: "github_repository_unavailable") }
        if let branchAnswer { return try await branchAnswer() }
        return try starts.branches()
    }

    func createWorkspace(_ owner: OrganizationKey, _ request: CloudWorkspaceCreateRequest, key: String) async throws
        -> CloudWorkspaceCreateReply {
        guard owner.account == Self.account, owner.organizationID == organizationID,
              request.organizationId == organizationID else { throw ShellError.mismatchedOwner }
        startAttempts.append((request, key))
        if Self.slow.contains("-fixture-start-denied") {
            if startAttempts.count > 1 { throw CloudRefusal(status: 409, code: "cloud_computer_preparing") }
            throw CloudRefusal(status: 403, code: "github_cloud_access_denied", repository: request.repository)
        }
        if projectScenario == "missingAtSubmit" || (projectScenario == "retryMissing" && startAttempts.count == 2) {
            throw CloudRefusal(status: 404, code: "repository_branch_not_found",
                               repository: request.repository, branch: request.baseBranch)
        }
        // Pro or the seat ends between the page's last look at the organization and the tap.
        if let code = ["freeAtSubmit": "pro_required", "holdAtSubmit": "organization_member_on_hold"][projectScenario ?? ""] {
            throw CloudRefusal(status: 403, code: code)
        }
        try starts.check(request)
        if projectScenario == "many", request.repositories?.last?.baseBranch == "missing-api" {
            throw CloudRefusal(status: 404, code: "repository_branch_not_found",
                               repository: "example/mobile-api", branch: "missing-api")
        }
        if projectScenario == "missingBranch", request.baseBranch == "removed" {
            throw CloudRefusal(status: 404, code: "repository_branch_not_found", repository: request.repository)
        }
        createTries += 1
        if Self.slowCreate { while true { try await Task.sleep(for: .seconds(3_600)) } }
        if Self.createUnreachable && createTries == 1 { throw URLError(.notConnectedToInternet) }
        if let id = createKeys[key], var row = created.first(where: { $0["id"] as? String == id }) {
            try checkReceipt(request, key: key)
            row["repositories"] = nil
            return try decode(["workspace": row])
        }
        // The notes repository is made, then its answer refused, as a replay can be after GitHub access changes: the
        // same key finds it next time.
        let refuse = request.repository == "example/notes"
        var row = try rows(owner).first(where: { $0["id"] as? String == Self.writableID }) ?? [:]
        // The failed workspace still owns its ID after the fixture server restarts.
        let first = Self.slow.contains("-fixture-resume-failed") ? 2 : 1
        let id = String(format: "99999999-aaaa-4999-8999-%012d", created.count + first)
        row["id"] = id
        row["name"] = "New workspace"
        row["repository"] = request.repository
        if let project = request.projectId { row["projectId"] = project }
        if projectScenario == "wrongShareProject" { row["projectId"] = "77777777-0000-4000-8000-000000000002" }
        let branch = request.sourceBranch ?? ("zeros/new-workspace-" + String(id.prefix(8)))
        row["branch"] = branch
        row["baseBranch"] = request.baseBranch ?? request.repositories?.first?.baseBranch ?? "trunk"
        row["github"] = nil
        if request.sourceBranch != nil { row["sourceExisting"] = true }
        if let repositories = request.repositories {
            row["repositories"] = repositories.map { ["repository": $0.repository, "checkoutPath": "/home/user/" + $0.repository,
                                                       "branch": branch, "baseBranch": $0.baseBranch] }
            startCheckouts[id] = Dictionary(uniqueKeysWithValues: repositories.map {
                ($0.repository, StartFixtureCheckout(branch: branch, base: $0.baseBranch))
            })
        } else {
            startCheckouts[id] = [request.repository: StartFixtureCheckout(branch: branch, base: request.baseBranch ?? "trunk")]
        }
        if (Self.slow.contains("-fixture-create-preparing") && created.isEmpty) || ["baseWait", "baseFailed"].contains(projectScenario ?? "") {
            row["boatSandboxId"] = nil
            row["state"] = "creating"
            row["preparing"] = "computer"
        }
        if ["delayedMissing", "changedComputer", "sourceDenied", "sourceTimeout"].contains(projectScenario ?? "") {
            row["sourcePending"] = true
            row["state"] = "creating"
        }
        if created.isEmpty && Self.slow.contains("-fixture-start-terminal") {
            row["state"] = "creating"
            row["sourcePending"] = true
            row["boatSandboxId"] = nil
        }
        row["createdAt"] = "2026-03-01T00:00:00.000Z"
        row["activeAt"] = "2026-03-01T00:00:00.000Z"
        created.insert(row, at: 0)
        // Only the detail has the per-repository checkout documents.
        row["repositories"] = nil
        createKeys[key] = id
        if projectScenario == "loseCreate" || projectScenario == "retryMissing" { throw URLError(.networkConnectionLost) }
        try checkReceipt(request, key: key)
        if refuse { throw CloudRefusal(status: 409, code: "github_authorization_changed") }
        if ProcessInfo.processInfo.arguments.contains("-fixture-create-notice") {
            return try decode(["workspace": row, "unreadableSubmoduleCount": 2, "submoduleNotice": "legacy notice"])
        }
        return try decode(["workspace": row])
    }

    /// `-fixture-changed-list`, with `-fixture-lists`: every list after the first has a new workspace and one less.
    private static let changedList = ProcessInfo.processInfo.arguments.contains("-fixture-changed-list")

    private static func changed(_ list: [[String: Any]]) -> [[String: Any]] {
        list.map { row in
            guard row["name"] as? String == "Docs cleanup" else { return row }
            let now = Date().formatted(.iso8601)
            return row.merging(["id": "70000000-0000-4000-8000-000000000008", "name": "New idea", "createdAt": now,
                                "activeAt": now]) { $1 }
        }
    }

    private func writable(_ workspaceID: String) -> Bool {
        workspaceID == Self.writableID || created.contains { $0["id"] as? String == workspaceID }
    }

    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) async throws -> CloudWorkspaceListResponse {
        guard owner.organizationID == query.organizationId else { throw ShellError.mismatchedOwner }
        if Self.accessRemoved && owner.organizationID == organizationID { throw CloudRefusal(status: 404, code: "not_found") }
        if Self.unreachable { throw URLError(.timedOut) }
        if staysOnItsWay(owner) { while true { try await Task.sleep(for: .seconds(3_600)) } }
        if staleReads > 0, isLaterList {
            staleReads -= 1
            throw URLError(.timedOut)
        }
        if firstList == nil { firstList = Date() }
        var list = try rows(owner)
        if projectScenario == "first" { list = created }
        if Self.changedList, isLaterList { list = Self.changed(list) }
        if owner.organizationID == personalID { return try decode(["workspaces": list]) }
        let matches = list.filter { row in
            (!query.mine || row["creatorUserId"] as? String == owner.account.accountID) &&
                (query.archived == .include || (row["archivedAt"] != nil) == (query.archived == .only))
        }
        let cursor = "\(query.archived.rawValue):\(query.mine)+next"
        guard query.cursor == nil || query.cursor == cursor else { throw ShellError.missingFixture }
        let limit = Self.lists ? query.limit : min(query.limit, 2)
        return try decode(["teamSharing": 1,
                           "workspaces": query.cursor == nil ? Array(matches.prefix(limit)) : Array(matches.dropFirst(limit)),
                           "nextCursor": matches.count > limit && query.cursor == nil ? cursor as Any : NSNull()])
    }

    static let toolsExample = ProcessInfo.processInfo.environment["TOOLS_EXAMPLE"]
    private var failedTools = false

    func chatTools(_ chat: ChatCacheKey) async throws -> CloudChatTools? {
        guard let example = Self.toolsExample, chat.workspace.workspaceID == Self.writableID,
              chat.chatID.hasPrefix("chat-") || (example == "new-chat" && sent.contains {
                  $0.workspaceId == chat.workspace.workspaceID && $0.chatId == chat.chatID
              }) else { return nil }
        if example == "failed", !failedTools {
            failedTools = true
            throw CloudReadFailure.unavailable
        }
        func row(_ id: String, _ name: String, _ state: String) -> [String: Any] {
            ["id": id, "name": name, "enabled": state != "off", "state": state, "observedAt": NSNull(),
             "canToggle": false, "canRetry": false]
        }
        let tools = [row("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Calendar", "unknown"),
                     row("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Figma", "off"),
                     row("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Linear", "needs-auth")]
        return try decode(["tools": example == "empty" ? [] : tools])
    }

    private var started = false
    private var attemptedBridge = false
    private static let waitsForWake = ProcessInfo.processInfo.arguments.contains("-fixture-new-chat-wake")
    private(set) var explicitStarts: [ChatCacheKey.Workspace] = []

    private(set) var recoveries: [ChatCacheKey.Workspace] = []

    func recoverWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        guard startCheckouts[key.workspaceID] != nil, ["recoverable", "loseRecovery", "lateRecovery"].contains(projectScenario ?? "")
        else { throw ShellError.missingFixture }
        recoveries.append(key)
        // Detail still sees the old failed row until the transaction commits.
        if projectScenario == "lateRecovery" { throw URLError(.networkConnectionLost) }
        let lost = projectScenario == "loseRecovery"
        projectScenario = "capacityWait"
        if lost { throw URLError(.networkConnectionLost) }
        return try await detail(key)
    }

    private(set) var workspaceStops: [ChatCacheKey.Workspace] = []

    func stopWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        let before = try await detail(key)
        workspaceStops.append(key)
        if Self.slow.contains("-fixture-hold-workspace-stop") { try await Task.sleep(for: .seconds(3600)) }
        if projectScenario == "unchangedStop" { return before }
        if let index = created.firstIndex(where: { $0["id"] as? String == key.workspaceID }) {
            let base = before.workspace.preparing == "computer"
            created[index]["state"] = base ? "failed" : "stopped"
            created[index]["errorCode"] = base ? "cloud_create_stopped" : nil
            created[index]["preparing"] = nil
        }
        if projectScenario == "lostStop" { throw URLError(.networkConnectionLost) }
        return try await detail(key)
    }

    func startWorkspace(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        explicitStarts.append(key)
        if projectScenario == "idleAfterCreate", startCheckouts[key.workspaceID] != nil {
            return try await detail(key)
        }
        guard Self.asleep, !started, !Self.viewOnly, key.workspaceID == Self.writableID else { throw ShellError.missingFixture }
        started = true
        return try await detail(key)
    }

    func detail(_ key: ChatCacheKey.Workspace) async throws -> CloudWorkspaceResponse {
        if projectScenario == "closedDenied", startCheckouts[key.workspaceID] != nil {
            throw CloudRefusal(status: 403, code: "cloud_source_access_denied")
        }
        if listScenario == "offline-list" { throw URLError(.notConnectedToInternet) }
        if key.workspaceID == Self.writableID { try await Self.openingRequest(list: false) }
        let owner = OrganizationKey(account: key.account, organizationID: key.organizationID)
        let list = try rows(owner)
        if key.organizationID == organizationID {
            if key.workspaceID == Self.refusedLinkID {
                throw CloudRefusal(status: 409, code: "team_ownership_required")
            }
            if key.workspaceID == Self.teamLinkID, var team = list.first {
                team["id"] = key.workspaceID
                team["creatorUserId"] = NSNull()
                return try decode(["workspace": team])
            }
        }
        if key.workspaceID == "99999999-aaaa-4999-8999-000000000001",
           Self.slow.contains("-fixture-resume-base") || Self.slow.contains("-fixture-resume-failed"),
           var row = list.first(where: { $0["id"] as? String == Self.writableID }) {
            row["id"] = key.workspaceID
            row["branch"] = "zeros/new-workspace-99999999"
            row["repository"] = "example/project"
            row["boatSandboxId"] = nil
            if Self.slow.contains("-fixture-resume-failed") {
                row["createdAt"] = "2026-03-01T00:00:00.000Z"
                row["activeAt"] = row["createdAt"]
                row["state"] = "failed"
                row["sourcePending"] = nil
                row["errorCode"] = "cloud_computer_preparation_failed"
            } else if workspaceStops.contains(key) {
                row["state"] = "failed"
                row["errorCode"] = "cloud_create_stopped"
            } else {
                row["state"] = "creating"
                row["preparing"] = "computer"
            }
            return try decode(["workspace": row])
        }
        guard var row = list.first(where: { $0["id"] as? String == key.workspaceID }) else {
            throw ShellError.missingFixture
        }
        if Self.slow.contains("-fixture-start-terminal"), row["sourcePending"] as? Bool == true {
            row["state"] = "failed"
            row["errorCode"] = "worker_boot_timeout"
        }
        if startCheckouts[key.workspaceID] != nil && workspaceStops.isEmpty {
            switch projectScenario {
            case "stoppedAfterOptions", "wokeAfterStop":
                row["state"] = projectScenario == "stoppedAfterOptions" ? "stopped" : "running"
                row["personStoppedAt"] = "2026-03-01T00:00:01.000Z"
            case "baseFailed":
                row["state"] = "failed"
                row["preparing"] = nil
                row["errorCode"] = "cloud_computer_preparation_failed"
                if let index = created.firstIndex(where: { $0["id"] as? String == key.workspaceID }) { created[index] = row }
            case "baseReady":
                row["state"] = "running"
                row["preparing"] = nil
            case "recoverable", "loseRecovery", "lateRecovery", "failedAgain":
                row["state"] = "failed"
                row["recoverable"] = true
                row["updatedAt"] = projectScenario == "failedAgain" ? "2026-03-01T00:03:00.000Z" : "2026-03-01T00:01:00.000Z"
            case "capacityWait":
                row["state"] = "starting"
            default: break
            }
            if projectScenario == "stoppedElsewhere" {
                row["state"] = "failed"
                row["errorCode"] = "cloud_create_stopped"
            } else if projectScenario == "stoppedDuringAllocation" {
                row["state"] = "creating"
                row["personStoppedAt"] = "2026-03-01T00:00:01.000Z"
            }
        }
        if ["delayedMissing", "changedComputer", "sourceDenied", "sourceTimeout"].contains(projectScenario ?? ""), row["sourcePending"] as? Bool == true {
            row["state"] = "failed"
            row["errorCode"] = ["changedComputer": "cloud_computer_changed", "sourceDenied": "cloud_source_access_denied",
                                "sourceTimeout": "worker_boot_timeout"][projectScenario ?? ""] ?? "repository_branch_not_found"
        }
        if projectScenario == "idleAfterCreate", startCheckouts[key.workspaceID] != nil, !explicitStarts.contains(key) {
            row["state"] = "stopped"
        }
        if var sources = row["repositories"] as? [[String: Any]], !sources.isEmpty {
            switch projectScenario {
            case "extraCheckout":
                var added = sources[0]
                added["repository"] = "example/extra"
                added["checkoutPath"] = "/home/user/example/extra"
                sources.append(added)
            case "otherBase": sources[0]["baseBranch"] = "other"
            case "otherOrder": sources.reverse()
            default: break
            }
            row["repositories"] = sources
        }
        if let checkouts = startCheckouts[key.workspaceID], let name = row["repository"] as? String {
            row["github"] = checkouts[name]?.github
            if var repositories = row["repositories"] as? [[String: Any]] {
                for index in repositories.indices {
                    if let slug = repositories[index]["repository"] as? String {
                        repositories[index]["github"] = checkouts[slug]?.github
                    }
                }
                row["repositories"] = repositories
            }
        }
        if startCheckouts[key.workspaceID] != nil, !renames.isEmpty {
            row = renamed(row)
            if let repositories = row["repositories"] as? [[String: Any]] { row["repositories"] = repositories.map(renamed) }
        }
        return try decode(["workspace": row])
    }

    private func renamed(_ source: [String: Any]) -> [String: Any] {
        guard let old = source["repository"] as? String, let new = renames[old] else { return source }
        var source = source
        source["repository"] = new.name
        var github = source["github"] as? [String: Any]
        github?["repositoryId"] = new.number
        source["github"] = new.number == nil ? nil : github
        return source
    }

    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing {
        guard owner.account == Self.account else { throw ShellError.mismatchedOwner }
        switch owner.organizationID {
        case organizationID where projectScenario == "legacyOffline":
            throw URLError(.notConnectedToInternet)
        case organizationID where projectScenario == "legacySheet":
            legacyReads += 1
            if legacyReads == 2 { throw CloudRefusal(status: 409, code: "github_authorization_expired") }
            return try decode("FixtureRepositories")
        case organizationID where projectScenario == "legacyExpired":
            throw CloudRefusal(status: 409, code: "github_authorization_expired")
        case organizationID where projectScenario == "admin" || projectScenario == "member": return RepositoryListing(repositories: nil)
        case organizationID: return try decode("FixtureRepositories")
        case emptyID: return RepositoryListing(repositories: [])
        case personalID: return RepositoryListing(repositories: nil)
        default: throw ShellError.mismatchedOwner
        }
    }

    func decode<T: Decodable>(_ object: [String: Any]) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    func sessions(_ workspace: ChatCacheKey.Workspace) async throws -> CloudHistoryReply<CloudChatListResult> {
        if listScenario == "offline-list" { throw URLError(.notConnectedToInternet) }
        if workspace.workspaceID == Self.writableID {
            if listScenario == "opening", Self.openingCache != nil {
                try await seedListDraft(in: workspace)
            }
            try await Self.openingRequest(list: true)
            if listScenario == "move-failure", Self.openingCache != nil {
                let key = ChatCacheKey(workspace: workspace, chatID: "chat-1")
                if let folder = GRDBChatCache().attachments.url("probe", in: key)?.deletingLastPathComponent() {
                    try FileManager.default.createDirectory(at: folder.appending(path: "draft.json"), withIntermediateDirectories: true)
                }
            }
        }
        return try sessionList(workspace)
    }

    private var closedChats: Set<ChatCacheKey> = []

    func members(_ owner: OrganizationKey) async throws -> [CloudMember] {
        guard Self.remoteStop || FixtureTrouble.chosen != nil else { throw ShellError.missingFixture }
        let id = Self.remoteStop ? "99999999-9999-4999-8999-999999999999" : FixtureTrouble.creatorID
        let reply: CloudMembers = try decode(["members": [["id": id, "display_name": "Maya"]]])
        return reply.members
    }

    func editChat(_ key: ChatCacheKey, _ edit: CloudChatEdit) async throws -> CloudChatEditReply.Chat {
        guard ownsChat(key) else { throw ShellError.missingFixture }
        guard case .closed(let closed) = edit else { return try editListTitle(key, edit) }
        if closed { closedChats.insert(key) } else { closedChats.remove(key) }
        return try decode(["id": key.chatID, "archived": closed] as [String: Any])
    }

    private func sessionList(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> {
        let list = try rows(OrganizationKey(account: workspace.account, organizationID: workspace.organizationID))
        guard list.contains(where: { $0["id"] as? String == workspace.workspaceID })
            || (workspace.organizationID == organizationID && [Self.teamLinkID, Self.refusedLinkID].contains(workspace.workspaceID))
        else { throw ShellError.mismatchedOwner }
        var chats: [[String: Any]] = []
        if workspace.organizationID == organizationID, !created.contains(where: { $0["id"] as? String == workspace.workspaceID }),
           [workspaceID, Self.archivedID, Self.teamLinkID, Self.refusedLinkID, Self.writableID].contains(workspace.workspaceID),
           let url = Bundle.main.url(forResource: "FixtureSessions", withExtension: "json"),
           let fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any],
           let result = fixture["result"] as? [String: Any] {
            chats = result["chats"] as? [[String: Any]] ?? []
            if let choice = Self.missingChoice, !chats.isEmpty { chats[0].merge(choice) { _, new in new } }
        }
        if workspace.workspaceID == Self.writableID, ProcessInfo.processInfo.arguments.contains("-fixture-retry") {
            chats = ["retry", "model"].map { id in
                ["id": id, "title": id == "retry" ? "Stopped session" : "Missing model",
                 "agentId": "claude", "model": "claude-opus-5-5", "historyCache": ["revision": 1, "messageCount": 2]]
            }
        }
        if Self.slow.contains("-fixture-closed-dates") {
            let today = Calendar.current.startOfDay(for: Date())
            let yesterday = Calendar.current.date(byAdding: .day, value: -1, to: today) ?? today
            chats = Array(chats.prefix(2))
            chats.append(["id": "glass", "title": "Try the glass bar", "archived": true,
                          "closedAt": Int(yesterday.timeIntervalSince1970 * 1000), "updatedAt": 1700000000000])
            chats.append(["id": "icons", "title": "Icon sizes", "archived": true, "updatedAt": Int(today.timeIntervalSince1970 * 1000)])
        }
        if workspace.workspaceID == Self.writableID, let scenario = Self.fieldCase {
            chats = ["empty", "retry"].contains(scenario) ? [] : chats.filter { $0["id"] as? String == "chat-5" }
        }
        openingChats(&chats)
        if Self.workingAfterSend || Self.compacting, let index = chats.firstIndex(where: { $0["id"] as? String == "chat-2" }) {
            chats[index]["agentId"] = "claude"
            chats[index]["model"] = "claude-opus-5-5"
        }
        if let trouble = FixtureTrouble.chosen, workspace.workspaceID == Self.writableID, !chats.isEmpty {
            chats[0] = trouble.chat(compacted: answeredAsks.contains("compact"))
        }
        for key in closedChats where key.workspace == workspace {
            if let index = chats.firstIndex(where: { $0["id"] as? String == key.chatID }) { chats[index]["archived"] = true }
        }
        listChats(&chats)
        if Self.stopScenario == .newer || Self.stopScenario == .writing, let index = chats.firstIndex(where: { $0["id"] as? String == "chat-1" }) {
            chats[index]["historyCache"] = ["messageCount": 2, "revision": 1]
        }
        if steerStatus != nil, let index = chats.firstIndex(where: { $0["id"] as? String == "chat-7" }) {
            chats[index]["historyCache"] = ["messageCount": 501, "revision": 1]
        }
        if Self.resumeFile, let index = chats.firstIndex(where: { $0["id"] as? String == "chat-6" }) {
            chats[index]["historyCache"] = ["messageCount": 56, "revision": 1]
        }
        if Self.codexPlanID != nil || Self.slow.contains("-fixture-written-plan"), let index = chats.firstIndex(where: { $0["id"] as? String == "chat-6" }) {
            chats[index]["agentId"] = "codex"
            chats[index]["model"] = "gpt-5.5"
            chats[index]["permissionMode"] = "plan"
        }
        // A session started on the phone is listed once its first message is accepted, as the server does.
        var started: [String] = []
        for receipt in sent where receipt.workspaceId == workspace.workspaceID && !started.contains(receipt.chatId)
            && !chats.contains(where: { $0["id"] as? String == receipt.chatId }) { started.append(receipt.chatId) }
        if !started.isEmpty { listsAfterSend += 1 }
        let named = listScenario == "named" || (listScenario == "renamed" && listsAfterSend > 1)
        let newChats = started.enumerated().map { index, id -> [String: Any] in
            let title: String
            if Self.toolsExample == "new-chat" { title = "Listed tools chat" }
            else if Self.slow.contains("-fixture-new-chat-plan") { title = "Accepted implementation" }
            else { title = listNames[id] ?? (named ? "My title" : "") }
            return ["id": id, "title": title, "updatedAt": 1_800_000_000_000 + index]
        }
        let listed = (newChats + chats).map { chat -> [String: Any] in
            let more = written.count { $0.workspace == workspace.workspaceID && $0.chat == chat["id"] as? String }
            guard more > 0 else { return chat }
            let held = chat["historyCache"] as? [String: Int] ?? [:]
            return chat.merging(["historyCache": ["revision": (held["revision"] ?? 0) + more,
                                                  "messageCount": (held["messageCount"] ?? 0) + more]]) { $1 }
        }
        return try decode(["result": ["chats": listed, "chatDeletions": []]])
    }

    private func history(_ key: ChatCacheKey) throws -> (revision: Int, messageCount: Int) {
        guard let chat = try sessionList(key.workspace).result.chats.first(where: { $0.id == key.chatID }) else {
            throw ShellError.mismatchedOwner
        }
        return chat.historyCache.map { ($0.revision, $0.messageCount) } ?? (0, 0)
    }

    private static let viewerApproval = ProcessInfo.processInfo.arguments.contains("-fixture-viewer-approval")
    private let viewerAsk: Bool
    private let steerStatus: String?

    private let shareUploads: Bool

    init(viewerQuestion: Bool = ProcessInfo.processInfo.arguments.contains("-fixture-viewer-question"), steerStatus: String? = nil,
         shareUploads: Bool = ProcessInfo.processInfo.arguments.contains("-fixture-share")) {
        self.shareUploads = shareUploads
        self.steerStatus = steerStatus
        if Self.slow.contains("-fixture-new-chat-photo") { listScenario = "new-chat-files" }
        viewerAsk = Self.viewerApproval || viewerQuestion
    }

    func senders(_ key: ChatCacheKey, of messages: [String]) async throws -> [String: String] {
        if FixtureTrouble.chosen?.cause != nil, let actor = Self.sharedActor, messages.contains("request") {
            return ["request": actor]
        }
        if ["mine", "held"].contains(listScenario ?? "") { return try listSenders(messages) }
        guard Self.codexPlanID != nil || Self.slow.contains("-fixture-written-plan"), let actor = Self.sharedActor else { throw ShellError.missingFixture }
        return messages.contains("opening") ? ["opening": actor] : [:]
    }

    /// The viewer gets the question and its later answer at the same index, without a bridge frame.
    private func viewerRow(answered: Bool) throws -> [String: Any] {
        let id = Self.viewerApproval ? "command" : "runner-question"
        let prompt = "Which runner should the parity tests use?"
        let question: [String: Any] = [
            "id": "runner", "prompt": prompt, "question": prompt, "allowOther": true, "defaultOptionIds": ["vitest"],
            "options": [["id": "vitest", "label": "Vitest (Recommended)", "description": "Matches the rest of the repo."],
                        ["id": "jest", "label": "Jest", "description": "Keeps the old config."]],
        ]
        var fields: [String: Any] = [
            "id": "tool-" + id, "kind": "tool", "toolCallId": id, "nativeToolCallId": "native-7",
            "createdAt": 1700000220000, "updatedAt": 1700000220000,
        ]
        if Self.viewerApproval {
            fields["title"] = "Run: pnpm test:parity"
            fields["toolKind"] = "execute"
            fields["status"] = "pending"
            fields["rawInput"] = ["approvalKind": "command", "command": "pnpm test:parity", "reason": "Check the new runner."]
        } else {
            fields["title"] = "User input"
            fields["toolKind"] = "question"
            fields["status"] = answered ? "completed" : "in_progress"
            fields["rawInput"] = ["questions": [question]]
            if answered {
                fields["settledAt"] = 1700000230000
                fields["updatedAt"] = 1700000230000
                fields["rawOutput"] = ["zerosQuestion": ["outcome": "answered", "summary": "Vitest (Recommended)",
                                                       "answers": [["prompt": prompt, "value": "Vitest (Recommended)"]]]]
            }
        }
        let data = try JSONSerialization.data(withJSONObject: fields)
        var row: [String: Any] = ["index": 2, "msgId": "tool-" + id, "kind": "tool", "createdAt": 1700000220000,
                                  "payload": String(decoding: data, as: UTF8.self)]
        if answered { row["result"] = ["reason": "answered", "replyId": "other-device"] }
        return row
    }

    private static var codexPlanID: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let flag = arguments.firstIndex(of: "-fixture-codex-plan") else { return nil }
        return arguments.dropFirst(flag + 1).first
    }

    private var missedNews = false

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) async throws -> CloudHistoryReply<TranscriptRange> {
        if listScenario == "offline-list" { throw URLError(.notConnectedToInternet) }
        if key.chatID == "chat-1" { try await Self.openingRange() }
        let history = try history(key)
        guard case let .range(chat, from, to) = request, chat == key.chatID,
              from >= 0, to >= from, to - from <= CloudHistoryRequest.rangeLimit else { throw ShellError.missingFixture }
        let bounds = min(from, history.messageCount)..<min(to, history.messageCount)
        let run = Self.slow.contains("-fixture-chat-decisions") ? "FixtureChatDecisions" : "FixtureAgentRun"
        let sample: [CloudMessageRow] = try decode(["chat-5": run, "chat-6": "FixturePlanReview",
                                                     "chat-7": "FixtureNeedsYou"][key.chatID]
            ?? (Self.slow.contains("-fixture-recorded-files") ? "FixtureRecordedFiles" : "FixtureTranscript"))
        let longTurn = key.chatID == "chat-2" && Self.slow.contains("-fixture-recorded-files")
        let own = written.filter { $0.workspace == key.workspace.workspaceID && $0.chat == key.chatID }
        // After acceptance the chat reads its first message. Tell the normal queue
        // to read the completed receipt before the next ordinary Send.
        if Self.slow.contains("-fixture-complete-first-turn"), own.count == 1, bounds.contains(0) {
            let target = AccountStreamTarget(organizationId: key.workspace.organizationID, workspaceId: key.workspace.workspaceID)
            chatEvents.continuation.yield(.receipt(target, chatId: key.chatID, revision: 1))
        }
        let compaction = Self.compacting && key.chatID == "chat-2"
        if compaction { chatEvents.continuation.yield(.live([key.workspace.workspaceID: [key.chatID: .working]])) }
        func row(_ index: Int) throws -> [String: Any] {
            if compaction, index == history.messageCount - 1 {
                return ["index": index, "msgId": "compact", "kind": "tool", "createdAt": index,
                        "payload": #"{"toolCallId":"compact","toolKind":"compaction","status":"in_progress","title":"Compact","rawInput":{"trigger":"auto"}}"#]
            }
            if Self.remoteStop, key.chatID == "chat-1", index == 0 {
                return ["index": 0, "msgId": "plan-1", "kind": "text", "createdAt": 1700000000000,
                        "payload": #"{"role":"user","text":"What changed in the notebook?","turnSummary":{"status":"cancelled","endedAt":1700000000020}}"#]
            }
            if key.chatID == "chat-1", let item = try listRow(index) { return item }
            if let steerStatus, key.chatID == "chat-7" {
                if index == 0, steerStatus == "disconnected" { throw URLError(.networkConnectionLost) }
                if index == 500 {
                    var question = try viewerRow(answered: false)
                    question["index"] = index
                    return question
                }
                let payload = switch index {
                case 0: #"{"role":"user","text":"Check","turnSummary":{"status":"\#(steerStatus)"}}"#
                case 1: #"{"role":"user","text":"Also this","steeredTurnId":"turn-0"}"#
                default: #"{"role":"agent","text":"Checking","phase":"commentary"}"#
                }
                return ["index": index, "msgId": "turn-\(index)", "kind": "text", "payload": payload, "createdAt": index]
            }
            if viewerAsk, key.workspace.workspaceID == workspaceID, key.chatID == "chat-7", index == 2 {
                return try viewerRow(answered: false)
            }
            let place = index - (history.messageCount - own.count)
            if place >= 0 {
                let payload = try JSONEncoder().encode(own[place].message)
                return ["index": index, "msgId": own[place].id, "kind": "text",
                        "createdAt": Self.workingAfterSend ? own[place].startedAt : 1_767_225_600_000 + place,
                        "payload": String(decoding: payload, as: UTF8.self)]
            }
            if key.chatID == "retry" || key.chatID == "model" {
                return try failedTurn(index, missingModel: key.chatID == "model")
            }
            if key.chatID == "chat-1", FixtureDock.agents || (FixtureDock.stream && index == 5) {
                return try FixtureDock.history(index)
            }
            if key.chatID == "chat-1", let trouble = FixtureTrouble.chosen { return try trouble.row(index) }
            if Self.slow.contains("-fixture-written-plan"), key.chatID == "chat-6" {
                let payload = switch index {
                case 0: #"{"role":"user","text":"Plan this","turnSummary":{"status":"completed","agentId":"codex"}}"#
                case 1: #"{"role":"agent","text":"Checked the rows."}"#
                default: ##"{"role":"agent","text":"# Working rows\n1. Read the rows.","codexPlanReady":true}"##
                }
                return ["index": index, "msgId": index == 0 ? "opening" : "written-\(index)", "kind": "text",
                        "payload": payload, "createdAt": index]
            }
            if key.chatID == "chat-6", let plan = Self.codexPlanID {
                let later = ProcessInfo.processInfo.arguments.contains("-fixture-later-message")
                let marked = index == (later ? 1 : 2)
                let text = marked ? "# One loader for working rows\n1. Read the rows.\n2. Use the run stream."
                    : index == 0 ? "Plan the change" : later ? "Implement the approved plan." : "I checked the rows."
                var fields: [String: Any] = ["role": index == 0 || (later && index == 2) ? "user" : "agent", "text": text]
                if marked { fields["codexPlanReady"] = true }
                let payload = try JSONSerialization.data(withJSONObject: fields)
                return ["index": index, "msgId": index == 0 ? "opening" : marked ? plan : "step-\(index)", "kind": "text",
                        "payload": String(decoding: payload, as: UTF8.self), "createdAt": 1_700_000_000_000 + index]
            }
            if key.chatID == "chat-1", ProcessInfo.processInfo.arguments.contains("-fixture-model-change") {
                let words = ["Plan the change", "Ready.", "Build it", "Built.", "Check it", "Checked."]
                let start = 1_700_000_000_000 + index * 1000
                var fields: [String: Any] = ["role": index.isMultiple(of: 2) ? "user" : "agent", "text": words[index]]
                if index.isMultiple(of: 2) {
                    fields["turnSummary"] = ["agentId": "claude", "status": "completed", "startedAt": start,
                        "endedAt": start + 1000, "run": ["model": index == 0 ? "claude-opus-5-5" : "claude-sonnet-5-6"]]
                }
                let payload = try JSONSerialization.data(withJSONObject: fields)
                return ["index": index, "msgId": "turn-\(index)", "kind": "text", "createdAt": start,
                        "payload": String(decoding: payload, as: UTF8.self)]
            }
            if key.chatID == "chat-5", index == 0, ProcessInfo.processInfo.arguments.contains("-fixture-context-kept") {
                return ["index": index, "msgId": "run-1", "kind": "text", "createdAt": 1700000000000,
                        "payload": #"{"role":"user","text":"Check the servers","turnSummary":{"agentId":"claude","status":"completed","run":{"model":"claude-opus-5-5"}}}"#]
            }
            if Self.fieldCase == "side", key.chatID == "chat-5", index == 8 {
                return ["index": index, "msgId": "run-9", "kind": "text", "createdAt": index,
                        "payload": #"{"role":"agent","text":"The notebook is ready."}"#]
            }
            if Self.quoteBack, key.chatID == "chat-5", index == 8 {
                let text = "Beginning of the answer.\n\n" + String(repeating: "Another paragraph in the answer.\n\n", count: 32) + "End of the answer."
                let payload = try JSONEncoder().encode(["role": "agent", "text": text])
                return ["index": index, "msgId": "run-9", "kind": "text", "createdAt": index, "payload": String(decoding: payload, as: UTF8.self)]
            }
            if key.chatID == "chat-4" {
                let payload = try JSONEncoder().encode(["toolCallId": "sample", "title": "Read output sample",
                    "toolKind": "read", "status": "completed", "rawOutput": String(repeating: "x", count: 2 * 1024 * 1024) + "End of sample"])
                return ["index": index, "msgId": "large-tool", "kind": "tool", "createdAt": index,
                        "payload": String(decoding: payload, as: UTF8.self)]
            }
            if Self.resumeFile, key.chatID == "chat-6" {
                // A concise transcript keeps at most 20,000 characters of each message.
                let payload = try JSONEncoder().encode(["role": index.isMultiple(of: 2) ? "user" : "agent",
                                                        "text": String(repeating: "Notes ", count: 3_300)])
                return ["index": index, "msgId": "notes-\(index)", "kind": "text", "createdAt": index,
                        "payload": String(decoding: payload, as: UTF8.self)]
            }
            if ["chat-1", "chat-5", "chat-6", "chat-7"].contains(key.chatID) || longTurn && ((1...3).contains(index) || index == 501) {
                if key.chatID == "chat-1", let row = try sideChatRow(index) { return row }
                let offset = longTurn ? (index == 501 ? 4 : index - 1) : index
                guard sample.indices.contains(offset) else { throw ShellError.missingFixture }
                if key.chatID == "chat-1", index == 4, Self.slow.contains("-fixture-dock-tasks") {
                    let payload = #"{"toolCallId":"run","toolKind":"background_task","title":"Run tests","status":"in_progress","rawInput":{"taskId":"run","taskType":"local_bash","name":"Run tests"}}"#
                    return ["index": index, "msgId": "plan-5", "kind": "tool", "createdAt": sample[offset].createdAt, "payload": payload]
                }
                if Self.changeCount, key.chatID == "chat-1", index == 4 { return Self.editRow(index) }
                if FixtureBridge.liveRows, key.chatID == "chat-7" {
                    return FixtureBridge.checks(finished: false)[index].merging(["index": index]) { $1 }
                }
                let item = sample[offset]
                if Self.slow.contains("-fixture-chat-retry"), item.msgId == "plan-6" {
                    return ["index": index, "msgId": item.msgId, "kind": item.kind, "createdAt": item.createdAt,
                            "payload": #"{"role":"agent","text":"The notebook now has a summary."}"#]
                }
                return ["index": index, "msgId": item.msgId, "kind": item.kind,
                        "payload": item.payload, "createdAt": item.createdAt]
            }
            if Self.longChat, key.chatID == "chat-2" {
                let words = "Notebook entry " + String(index + 1) + String(repeating: "\nMore notes", count: 6)
                let payload = try JSONEncoder().encode(["role": "user", "text": words])
                return ["index": index, "msgId": "entry-\(index)", "kind": "text",
                        "payload": String(decoding: payload, as: UTF8.self), "createdAt": index]
            }
            let role = index == 0 ? "user" : "agent"
            let payload = try JSONEncoder().encode(["role": role, "text": "Notebook entry \(index + 1)"])
            return ["index": index, "msgId": "entry-\(index)", "kind": "text",
                    "payload": String(decoding: payload, as: UTF8.self), "createdAt": index]
        }
        var result: [String: Any] = ["revision": history.revision, "messageCount": history.messageCount,
                                     "fromIndex": bounds.lowerBound, "toIndex": bounds.upperBound,
                                     "rows": try bounds.map(row)]
        if !longTurn && !bounds.isEmpty && bounds.lowerBound > 0 && !(steerStatus != nil && bounds.lowerBound == 1) {
            result["turnOpening"] = try row(0)
        }
        return try decode(["result": result])
    }

    private func failedTurn(_ index: Int, missingModel: Bool) throws -> [String: Any] {
        let id = index == 0 ? "request" : "failure:request", kind = index == 0 ? "text" : "error_notice"
        let time = 1_767_225_590_000 + index
        var fields: [String: Any] = ["id": id, "kind": kind, "createdAt": time]
        if index == 0 {
            fields["role"] = "user"
            fields["text"] = "Check the notebook"
            fields["turnSummary"] = ["agentId": "claude", "status": "failed", "run": ["model": "claude-opus-5-5"],
                                     "startedAt": time, "endedAt": time + 1]
        } else {
            fields["severity"] = "error"
            fields["message"] = "The agent could not complete this request."
            fields["turnFailure"] = ["turnId": "request", "kind": "protocol-error"]
            if missingModel {
                fields["cloud"] = ["source": "provider", "provider": "claude", "reason": "model-unavailable"]
                fields["message"] = "This model is unavailable for the provider account. Choose another model."
            }
        }
        return ["index": index, "msgId": id, "kind": kind, "createdAt": time,
                "payload": String(decoding: try JSONSerialization.data(withJSONObject: fields), as: UTF8.self)]
    }

    func since(_ key: ChatCacheKey, revision: Int) async throws -> CloudHistoryReply<CloudMessageDeltaResult> {
        if listScenario == "offline-list" { throw URLError(.notConnectedToInternet) }
        if Self.openingNews || Self.openingDeleted, key.chatID == (Self.longChat ? "chat-2" : "chat-1"), revision == 1 { return try await Self.news() }
        let history = try history(key)
        if Self.slow.contains("-fixture-chat-retry"), key.chatID == "chat-1", revision == 1 {
            guard missedNews else {
                missedNews = true
                throw URLError(.timedOut)
            }
            let row: [String: Any] = ["index": 5, "msgId": "plan-6", "kind": "text", "createdAt": 1_700_000_000_005,
                                      "payload": #"{"role":"agent","text":"Two checks passed."}"#]
            return try decode(["result": ["resync": false, "revision": 2, "fromRevision": revision,
                                          "messageCount": history.messageCount, "rows": [row]]])
        }
        if viewerAsk, !Self.viewerApproval, key.workspace.workspaceID == workspaceID, key.chatID == "chat-7" {
            return try decode(["result": ["resync": false, "fromRevision": revision, "revision": 2,
                                          "messageCount": 3, "rows": revision == 1 ? [try viewerRow(answered: true)] : []]])
        }
        return try decode(["result": ["resync": revision != history.revision, "revision": history.revision,
                                      "fromRevision": revision, "messageCount": history.messageCount, "rows": []]])
    }

    private func decode<T: Decodable>(_ name: String) throws -> T {
        guard let url = Bundle.main.url(forResource: name, withExtension: "json") else { throw ShellError.missingFixture }
        return try JSONDecoder().decode(T.self, from: Data(contentsOf: url))
    }

    private var stopCount: String?
    func stopsAt(_ count: String) { stopCount = count }
    private(set) var promptAttempts: [(creates: Int, prompt: CloudPromptRequest)] = []
    private var sent: [CloudPromptReceipt] = []
    /// What you sent, which the chat's history keeps as the server's does.
    private nonisolated struct WrittenMessage: Encodable {
        let role = "user"
        let text: String
        let retryText: String?
        let attachments: [CloudPromptAttachment]?
    }
    private var written: [(workspace: String, chat: String, id: String, message: WrittenMessage, startedAt: Int)] = []
    /// Names of the photos and files each accepted message carried, in order.
    private(set) var sentAttachments: [[String]] = []
    private var epoch = 0

    private func ownsChat(_ key: ChatCacheKey) -> Bool {
        key.workspace.account == Self.account && key.workspace.organizationID == organizationID
            && (key.workspace.workspaceID == workspaceID || writable(key.workspace.workspaceID))
    }

    /// The writable workspace's bridge: "Needs you" waits on a question and an approval until each is answered.
    func openBridge(_ key: ChatCacheKey.Workspace) throws -> any BridgeSocket {
        if Self.waitsForWake, key.workspaceID == Self.writableID { attemptedBridge = true }
        guard key.account == Self.account, key.organizationID == organizationID, writable(key.workspaceID) else {
            throw CloudRefusal(status: 403, code: "forbidden")
        }
        if projectScenario == "linkedUpload", startCheckouts[key.workspaceID] != nil {
            return SessionSampleBridge(SessionSample(uploads: uploads))
        }
        if key.workspaceID == Self.writableID, !FixtureDock.agents, let bridge = Self.pullBridge() { return bridge }
        if ["failed", "connecting", "live-empty"].contains(Self.toolsExample ?? "") || Self.toolsExample == "asleep" && started {
            var sample = SessionSample(answers: ["AGENT_LOAD_SESSION": ["agentId": "claude", "executionId": "run",
                "sessionId": "run", "promptActive": false, "response": ["executionId": "run", "sessionId": "run"]]])
            if Self.toolsExample != "failed" {
                let entries: CloudJSONValue = Self.toolsExample == "live-empty" ? [] : [
                    ["id": "Calendar_aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa", "name": "Calendar", "status": "connected"]
                ]
                sample.answers["tools.session.repositoryInventory"] = ["state": "ready", "entries": entries,
                    "groups": [["kind": "mcp", "state": "ready", "entries": entries]]]
            }
            return SessionSampleBridge(sample)
        }
        if Self.asleep && started {
            return SessionSampleBridge(SessionSample(answers: ["file.tree": ["files": ["App/ActivityLead.swift"]]]))
        }
        if Self.stopScenario == .writing {
            let rows: [CloudJSONValue] = try decode("FixtureTranscript")
            return SessionSampleBridge(SessionSample(answers: [
                "messages.window": ["cutRevision": true, "historyState": ["revision": 1],
                                    "userRevision": 0, "messages": .array(rows)],
                "expectedHistory": ["revision": 1, "lastMsgId": "plan-6", "userRevision": 0, "sequence": "1"],
                "turns.reset": ["resetId": "reset-1", "applied": [], "conflicts": [], "skipped": []],
            ]))
        }
        if ProcessInfo.processInfo.arguments.contains("-fixture-pill-open") {
            return SessionSampleBridge(SessionSample(answers: [
                "file.tree": ["files": ["App/Design/ReviewTiming.swift", "App/DesignOld/Outside.swift"]],
                "skills.list": ["skills": [["id": "review-timing", "name": "Review timing", "description": "Check timing",
                                            "icon": "", "body": "Check timing", "path": "skills/review-timing.md",
                                            "content": "Check timing"]]],
                "file.read": ["kind": "text", "content": "let timing = 95"],
            ]))
        }
        guard let url = URL(string: "wss://relay.example.invalid") else { throw ShellError.missingFixture }
        let upgrade = WebSocketBridge.request(url: url, protocols: [CloudBridge.explicitWake])
        // A kept pull draft uploads its tiles through the session composer before any prompt is sent.
        let pullWorkspace = created.contains { $0["id"] as? String == key.workspaceID && $0["sourceExisting"] as? Bool == true }
        let keepFiles = newChatFiles || (Self.slow.contains("-fixture-resume-failed") && startCheckouts[key.workspaceID] != nil)
        return FixtureBridge(answered: answeredAsks, uploads: uploads, pullWorkspace: pullWorkspace,
                             newChatFiles: keepFiles, shareUploads: shareUploads && startCheckouts[key.workspaceID] != nil,
                             upgrade: upgrade) { [weak self] frame in
            await self?.startReply(frame, in: key)
        }
    }

    private func pillPullRequests(_ request: URLRequest, _ account: ChatCacheKey.Account) async throws -> Data {
        guard account == Self.account, ProcessInfo.processInfo.arguments.contains("-fixture-pill-open") else {
            throw ShellError.missingFixture
        }
        let response: CloudJSONValue = request.httpMethod == "POST" ? [
            "result": [["number": 43, "title": "Keep the entire description visible all the way to the words at the end of the title",
                        "state": "merged"]]
        ] : [
            "pullRequests": [["number": 42, "title": "Review timing", "isDraft": true, "headBranch": "timing",
                              "baseBranch": "main", "headRepository": "example/project", "url": "https://example.invalid/pull/42"]]
        ]
        return try JSONEncoder().encode(response)
    }

    /// Asks answered in this run, so a reconnect doesn't ask them again.
    private let answeredAsks = FixtureBridge.Answered()
    private let uploads = FixtureAttachments()
    private var lostReceiptPage = false
    private var dockFailed = false

    func failDockTurn() { dockFailed = true }

    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse {
        guard ownsChat(key), query.chatId == key.chatID else { throw ShellError.mismatchedOwner }
        let mine = sent.filter { $0.chatId == key.chatID && $0.workspaceId == key.workspace.workspaceID }
        if key.chatID == "chat-1", let cause = FixtureTrouble.chosen?.cause, mine.isEmpty {
            if FixtureTrouble.chosen == .silent, query.after == "1", !lostReceiptPage {
                lostReceiptPage = true
                throw URLError(.networkConnectionLost)
            }
            return try decode(FixtureTrouble.receipts(key, query: query, cause: cause))
        }
        if Self.remoteStop, key.chatID == "chat-1" {
            let receipt = ["workspaceId": key.workspace.workspaceID, "chatId": key.chatID, "userMessageId": "plan-1",
                           "sequence": "1", "epoch": "0", "acceptedAt": "2026-01-01T00:00:00.000Z", "workspaceState": "running"]
            var item: [String: Any] = ["receipt": receipt, "state": "cancelled", "payload": NSNull(),
                                       "cancelRequested": true, "cancelCause": "user", "stoppedByUserId": NSNull()]
            if Self.stopScenario == .mine { item["stoppedByUserId"] = Self.account.accountID }
            if Self.stopScenario == .teammate { item["stoppedByUserId"] = "99999999-9999-4999-8999-999999999999" }
            return try decode(["epoch": "1", "items": [item], "nextAfter": NSNull(), "queueRevision": 2])
        }
        let newChat = UUID(uuidString: key.chatID) != nil && startCheckouts[key.workspace.workspaceID] != nil
        if newChat && projectScenario == "unreadableCount" { throw URLError(.networkConnectionLost) }
        if (Self.waitsForWake || newChatFiles),
           mine.isEmpty && epoch == 0, UUID(uuidString: key.chatID) != nil {
            return try decode(["epoch": "0", "items": [], "nextAfter": NSNull(), "queueRevision": 0,
                               "stopCount": stopCount ?? "0.0.0"])
        }
        if mine.isEmpty && epoch == 0 {
            if newChat && query.after == "0" {
                return try decode(["epoch": "0", "items": [], "nextAfter": NSNull(), "queueRevision": 0,
                                   "stopCount": stopCount ?? "0.0.0"])
            }
            guard key.chatID == "chat-1" || ((Self.workingAfterSend || Self.compacting) && key.chatID == "chat-2"),
                  query.after == "0" else { throw ShellError.mismatchedOwner }
            if let count = stopCount ?? (Self.stopDuringUpload ? Self.uploadStopped.withLock({ $0 ? "0.1.0" : "0.0.0" }) : nil) {
                return try decode(["epoch": "0", "items": [], "nextAfter": NSNull(), "queueRevision": 0, "stopCount": count])
            }
            return try decode("FixturePrompts")
        }
        // Fixture turns finish as soon as they are read.
        let after = Int(query.after) ?? 0
        let items = try mine.filter { (Int($0.sequence) ?? 0) > after }.prefix(query.limit).map { receipt in
            if let status = try stopStatus(receipt, epoch: epoch) { return status }
            let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt))
            if Self.dockFailure, key.chatID == "chat-1", receipt.sequence == "1" {
                return ["receipt": encoded, "state": dockFailed ? "failed" : "accepted", "begun": true,
                        "payload": NSNull(), "cancelRequested": false] as [String: Any]
            }
            return ["receipt": encoded, "state": Self.waitsForWake ? "queued" : "completed", "payload": NSNull(), "cancelRequested": false] as [String: Any]
        }
        var page: [String: Any] = ["epoch": String(epoch), "items": items, "nextAfter": NSNull(), "queueRevision": sent.count]
        if newChat || newChatFiles { page["stopCount"] = stopCount ?? "0.0.0" }
        return try decode(page)
    }

    private var refusedForRetry: Data?
    private var refusedForLogin: Data?
    private var reportedMissingLogin = false

    func send(_ key: ChatCacheKey, body: Data) async -> CloudSendOutcome {
        if listScenario == "refused" || listScenario == "waiting-error" { return .refused("model_unavailable") }
        if Self.openingDeleted, key.chatID == "chat-1" { return .neverLeft }
        guard ownsChat(key), let prompt = try? JSONDecoder().decode(CloudPromptRequest.self, from: body),
              prompt.chatId == key.chatID else { return .refused("mismatched_owner") }
        promptAttempts.append((startAttempts.count, prompt))
        if Self.waitsForWake {
            guard Self.asleep, !started, !attemptedBridge, sent.isEmpty,
                  UUID(uuidString: key.chatID) != nil, key.workspace.workspaceID == Self.writableID,
                  let fields = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                  fields["expectedStopCount"] as? String == "0.0.0" else { return .refused("invalid_request") }
        }
        if Self.slow.contains("-fixture-new-chat-plan") {
            let message = PromptAttachment.recover(prompt)
            let markdown = "# One loader for working rows\n1. Read the rows.\n2. Use the run stream."
            guard UUID(uuidString: key.chatID) != nil, key.workspace.workspaceID == Self.writableID,
                  sent.isEmpty, prompt.agentId == .codex, prompt.permissionMode == .bypass,
                  prompt.prompt.count == 2, prompt.planReview == nil,
                  case .text("Implement the attached approved plan.", _) = prompt.prompt[0],
                  message.text == "Implement the attached approved plan.",
                  message.attachments.count == 1, message.attachments[0].name == "plan.md",
                  message.attachments[0].content == .text(markdown) else { return .refused("invalid_request") }
        }
        if Self.slow.contains("-fixture-new-chat-working"),
           prompt.agentId != .codex || prompt.permissionMode != .plan || !sent.isEmpty {
            return .refused("invalid_request")
        }
        if listScenario == "retry-once" {
            guard let refusedForRetry else {
                self.refusedForRetry = body
                return .refused("model_unavailable")
            }
            guard body == refusedForRetry else { return .refused("prompt_conflict") }
        }
        if Self.slow.contains("-fixture-long-side-chat"), UUID(uuidString: key.chatID) != nil {
            guard let context = prompt.preamble(nil), context.contains("The notebook is ready."),
                  prompt.bubble?.retryText == context + "Show the examples",
                  prompt.bubble?.displayText == "Show the examples" else { return .refused("invalid_request") }
        }
        let retriedPhoto = Self.slow.contains("-fixture-resume-failed") && startCheckouts[key.workspace.workspaceID] != nil
        if newChatFiles || retriedPhoto, UUID(uuidString: key.chatID) != nil, !sent.contains(where: { $0.chatId == key.chatID }) {
            guard retriedPhoto || key.workspace.workspaceID == Self.writableID,
                  let fields = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
                  fields["expectedStopCount"] as? String == (stopCount ?? "0.0.0"),
                  let files = prompt.bubble?.attachments, !files.isEmpty else { return .refused("attachment_missing") }
            if Self.slow.contains("-fixture-new-chat-photo"),
               files.count != 1 || files.first?.kind != .image || prompt.bubble?.displayText != "Keep these words" {
                return .refused("attachment_missing")
            }
            for item in files {
                guard item.delivery == .reference, let id = item.attachmentId, let path = item.diskPath,
                      path == AttachmentPolicy.path(id: id, name: item.name),
                      let file = await uploads.file(path), file.type == item.mimeType,
                      Double(file.bytes.count) == item.size else { return .refused("attachment_missing") }
            }
        }
        if Self.fieldCase == "refusal" {
            let fields = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
            if fields?["speed"] as? String == "fast" { return CloudSendOutcome(status: 503, code: "prompt_speed_unavailable") }
        }
        if let previous = sent.first(where: { $0.userMessageId == prompt.userMessageId }) { return .accepted(previous) }
        if startCheckouts[key.workspace.workspaceID] != nil,
           let fields = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let count = fields["expectedStopCount"] as? String, count != (stopCount ?? "0.0.0") {
            return .refused("workspace_stopped")
        }
        if FixtureTrouble.chosen == .refused || FixtureTrouble.chosen == .mineRefused {
            guard let refusedForLogin else {
                self.refusedForLogin = body
                return CloudSendOutcome(status: 409, code: "agent_login_required", waitsForCreator: FixtureTrouble.chosen == .refused)
            }
            guard body == refusedForLogin else { return .refused("prompt_conflict") }
        }
        if let trouble = FixtureTrouble.chosen, !trouble.accepts(prompt, compacted: answeredAsks.contains("compact")) {
            return .refused("invalid_request")
        }
        if Self.slow.contains("-fixture-move-edit"), prompt.agentId == .codex { return .neverLeft }
        if Self.fullPhoto, prompt.bubble?.attachments?.map(\.name) != ["Photo.jpg"] { return .refused("attachment_missing") }
        if Self.stopDuringUpload, Self.uploadStopped.withLock({ $0 }),
           let fields = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let expected = fields["expectedStopCount"] as? String, expected != "0.1.0" {
            return .refused("workspace_stopped")
        }
        guard let receipt: CloudPromptReceipt = try? decode([
            "workspaceId": key.workspace.workspaceID, "chatId": key.chatID, "userMessageId": prompt.userMessageId,
            "sequence": String(sent.count + 1), "epoch": String(epoch), "acceptedAt": "2026-01-01T00:00:00.000Z",
            "workspaceState": Self.waitsForWake ? "starting" : "running",
        ]) else { return .lost }
        sent.append(receipt)
        if Self.workingAfterSend {
            // A live event is a workspace snapshot. The original chat is still running too.
            var chats: [String: AccountStreamLiveState] = [key.chatID: .working]
            if Self.slow.contains("-fixture-new-chat-working") { chats["chat-1"] = .working }
            chatEvents.continuation.yield(.live([key.workspace.workspaceID: chats]))
        }
        if Self.waitsForWake { return .accepted(receipt) }
        let text = prompt.bubble?.displayText ?? PromptAttachment.recover(prompt).text
        let files = newChatFiles || retriedPhoto ? prompt.bubble?.attachments : nil
        if !text.isEmpty || files?.isEmpty == false {
            let message = WrittenMessage(text: text, retryText: prompt.bubble?.retryText, attachments: files)
            written.append((key.workspace.workspaceID, key.chatID, prompt.userMessageId, message, prompt.startedAt))
        }
        sentAttachments.append(prompt.bubble?.attachments?.map(\.name) ?? [])
        if let probe = await Self.shareProbe {
            await probe.observe(prompt.bubble?.attachments?.count == 1 ? .accepted(receipt) : .refused("attachment_missing"))
        }
        return listScenario == "lost" ? .lost : .accepted(receipt)
    }

    private var fieldOptionsFailed = false

    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? {
        try agentOptions(key, disconnected: nil)
    }

    func agentOptions(_ key: ChatCacheKey.Workspace, disconnected: CloudAgentID?) throws -> CloudAgentOptions? {
        guard key.account == Self.account, key.organizationID == organizationID,
              key.workspaceID == workspaceID || writable(key.workspaceID) else { throw ShellError.mismatchedOwner }
        if key.workspaceID == Self.writableID, let scenario = Self.fieldCase {
            if scenario == "retry", !fieldOptionsFailed {
                fieldOptionsFailed = true
                throw URLError(.timedOut)
            }
            return try Self.fieldOptions(key.workspaceID, scenario: scenario)
        }
        func model(_ id: String, _ label: String, _ levels: [String], _ effort: String? = nil) -> [String: Any] {
            ["id": id, "label": label, "effortLevels": levels, "defaultEffort": effort ?? NSNull()] as [String: Any]
        }
        func agent(_ id: String, _ name: String, _ models: [[String: Any]]) -> [String: Any] {
            let models = id == disconnected?.rawValue ? [] : models
            return ["id": id, "name": name, "available": !models.isEmpty, "defaultModel": models.first?["id"] ?? NSNull(),
             "models": models] as [String: Any]
        }
        let levels = ["low", "medium", "high", "xhigh", "max"]
        var agents: [[String: Any]] = [
            agent("claude", "Claude", [model("claude-opus-5-5", "Claude Opus 5.5", levels, "medium"),
                                       model("claude-sonnet-5-5", "Claude Sonnet 5.5", levels)]),
            agent("codex", "Codex", [model("gpt-5.5", "GPT-5.5", ["low", "medium", "high"], "high")]),
            agent("cursor", "Cursor", []),
        ]
        if projectScenario == "lostEffort", startCheckouts[key.workspaceID] != nil {
            agents[0] = agent("claude", "Claude", [model("claude-opus-5-5", "Claude Opus 5.5", ["medium"], "medium")])
        }
        if projectScenario == "lostFast" || projectScenario == "fastRestored" {
            var opus = model("claude-opus-5-5", "Claude Opus 5.5", levels, "medium")
            opus["supportsFast"] = projectScenario == "fastRestored" || startCheckouts[key.workspaceID] == nil
            agents[0] = agent("claude", "Claude", [opus])
        }
        if projectScenario == "noModels", startCheckouts[key.workspaceID] != nil {
            agents = [agent("claude", "Claude", []), agent("codex", "Codex", [])]
        }
        FixtureTrouble.chosen?.options(&agents)
        if Self.slow.contains("-fixture-missing-agent") { agents.removeAll { $0["id"] as? String == "cursor" } }
        if refusedForLogin != nil, !reportedMissingLogin {
            reportedMissingLogin = true
            agents[0] = agent("claude", "Claude", [])
        }
        let modes: [[String: Any]] = [["id": "bypass", "label": "Full access"], ["id": "plan", "label": "Plan"]]
        let options: CloudAgentOptions = try decode(["workspaceId": key.workspaceID, "agents": agents,
                                                     "permissionModes": modes, "defaultPermissionMode": "bypass"])
        return options
    }

    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome {
        guard ownsChat(key), stop.chatId == key.chatID else { throw ShellError.mismatchedOwner }
        if Self.stopScenario == .newer || Self.stopScenario == .finished {
            let body = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(stop))
            guard let receipt = sent.last, body["expectedSequence"] == receipt.sequence,
                  body["expectedUserMessageId"] == receipt.userMessageId else { throw ShellError.missingFixture }
            let reply: CloudPromptStopReply = try decode(["chatId": key.chatID, "epoch": String(epoch),
                                                          "result": Self.stopScenario == .newer ? "newer_turn" : "already_finished"])
            return stop.outcome(for: reply)
        }
        if Self.stopScenario == .disconnected { throw URLError(.cannotConnectToHost) }
        epoch = max(epoch, (Int(stop.throughEpoch) ?? 0) + 1)
        if Self.stopScenario == .lost { throw URLError(.timedOut) }
        return .epochAdvanced
    }
}
/// A scripted bridge: ready at once, the asks after the load, and each answer taken and settled.
nonisolated final class FixtureBridge: BridgeSocket, @unchecked Sendable {
    static let liveRows = ProcessInfo.processInfo.arguments.contains("-fixture-live-rows")

    /// History still has the running task when the workspace gives its last answer and disconnects.
    static func checks(finished: Bool) -> [[String: Any]] {
        let status = finished ? "completed" : "in_progress", answer = finished ? "Both checks passed." : "Both checks"
        return [
            ["msgId": "ask-1", "kind": "text", "createdAt": 1, "payload": #"{"role":"user","text":"Run both checks."}"#],
            ["msgId": "ask-2", "kind": "tool", "createdAt": 2,
             "payload": #"{"toolCallId":"t","toolKind":"background_task","title":"Background Task","status":"\#(status)","rawInput":{"taskId":"t","taskType":"local_bash","name":"Run checks"}}"#],
            ["msgId": "ask-3", "kind": "text", "createdAt": 3, "payload": #"{"role":"agent","text":"\#(answer)"}"#],
        ]
    }

    nonisolated final class Answered: @unchecked Sendable {
        private let lock = NSLock()
        private var ids: Set<String> = []
        func insert(_ id: String) { lock.withLock { _ = ids.insert(id) } }
        func contains(_ id: String) -> Bool { lock.withLock { ids.contains(id) } }
    }

    private let feed: AsyncStream<Data>.Continuation
    private var frames: AsyncStream<Data>.Iterator
    private let answered: Answered

    private let features: Set<String>
    private let uploads: FixtureAttachments
    private let pullWorkspace: Bool
    private let newChatFiles: Bool
    private let shareUploads: Bool

    private let startReply: (@Sendable (CloudJSONValue) async -> CloudJSONValue?)?

    init(answered: Answered, uploads: FixtureAttachments, pullWorkspace: Bool, newChatFiles: Bool, shareUploads: Bool,
         upgrade: URLRequest? = nil,
         startReply: (@Sendable (CloudJSONValue) async -> CloudJSONValue?)? = nil) {
        self.startReply = startReply
        self.newChatFiles = newChatFiles
        self.shareUploads = shareUploads
        self.uploads = uploads
        self.pullWorkspace = pullWorkspace
        let names = upgrade?.value(forHTTPHeaderField: "X-Zeros-Client-Features") ?? ""
        features = Set(names.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) })
        let (stream, feed) = AsyncStream<Data>.makeStream()
        self.feed = feed
        frames = stream.makeAsyncIterator()
        self.answered = answered
        push(["type": "ENGINE_READY", "capabilities": []])
    }

    // The worker keeps the first piece across a lost reply. The next socket must ask how far it got.
    private static let partial = Mutex((bytes: 0, probed: false))

    private func writePart(_ frame: [String: Any]) throws {
        guard let params = frame["params"] as? [String: Any], let id = params["attachmentId"] as? String,
              let name = params["filename"] as? String, let total = params["totalBytes"] as? Int,
              total > AttachmentPolicy.pieceBytes, params["base64"] == nil, let resume = params["resume"] as? [String: Any],
              (resume["sha256"] as? String)?.count == 64 else { throw ShellError.missingFixture }
        let count = try Self.partial.withLock { partial -> Int? in
            if resume["probe"] as? Bool == true {
                partial.probed = true
                return partial.bytes
            }
            // The first piece has to arrive while the phone is away. Returning may finish the rest.
            guard (partial.bytes > 0 || FixtureTransport.away.withLock({ $0 })),
                  partial.probed, params["offset"] as? Int == partial.bytes,
                  let encoded = resume["chunk"] as? String, let data = Data(base64Encoded: encoded),
                  data.count == min(total - partial.bytes, AttachmentPolicy.pieceBytes) else {
                throw ShellError.missingFixture
            }
            partial.bytes += data.count
            partial.probed = false
            return partial.bytes == total ? total : nil
        }
        guard let count else { return close() }
        let path = AttachmentPolicy.path(id: id, name: name)
        var reply: [String: Any] = ["bytes": count, "mimeType": "text/plain", "relativePath": "", "absolutePath": ""]
        if count == total {
            reply["relativePath"] = path
            reply["absolutePath"] = "/workspace/" + path
        } else { reply["pending"] = true }
        push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": "attachment.write", "result": reply])
    }

    private func push(_ frame: [String: Any]) {
        var full = frame
        full["id"] = UUID().uuidString.lowercased()
        full["source"] = "engine"
        full["timestamp"] = 1
        if let data = try? JSONSerialization.data(withJSONObject: full) { feed.yield(data) }
    }

    func receive() async throws -> Data {
        guard let data = await frames.next() else { throw URLError(.networkConnectionLost) }
        return data
    }

    func send(_ text: String) async throws {
        guard let frame = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let type = frame["type"] as? String else { return }
        let chat = frame["chatId"] as? String ?? ""
        let lostQuestion = ProcessInfo.processInfo.arguments.contains("-fixture-lost-question")
        let expired = ProcessInfo.processInfo.arguments.contains("-fixture-question-expired")
        let elsewhere = ProcessInfo.processInfo.arguments.contains("-fixture-permission-elsewhere")
        let repeatApproval = ProcessInfo.processInfo.arguments.contains("-fixture-repeat-approval")
        let arguments = ProcessInfo.processInfo.arguments
        if type == "WORKSPACE_REQUEST", frame["op"] as? String == "skills.list", let id = frame["id"] as? String,
           arguments.contains("-fixture-commands") || arguments.contains("-fixture-skills-retry") {
            let retry = arguments.contains("-fixture-skills-retry")
            if retry && !answered.contains("skills") {
                answered.insert("skills")
                return push(["type": "WORKSPACE_ERROR", "requestId": id, "op": "skills.list",
                             "code": "CLOUD_V2_INTERNAL", "message": "Unavailable"])
            }
            // A provider update is independent of the request. Deliver it before the first skills reply.
            if !retry && !answered.contains("commands") {
                answered.insert("commands")
                let commands = [["name": "cost", "kind": "command", "description": "What this chat has used"],
                                ["name": "fast", "kind": "command", "description": "Toggle fast mode"]]
                push(["type": "AGENT_SESSION_UPDATE", "chatId": "chat-5", "agentId": "claude", "executionId": "run",
                      "notification": ["sessionId": "run", "update": ["sessionUpdate": "available_commands_update",
                                                                      "availableCommands": commands]]])
            }
            let skills = retry ? [["id": "review-timing", "name": "Review timing", "description": "Check timing"]] : []
            return push(["type": "WORKSPACE_RESPONSE", "requestId": id, "op": "skills.list", "result": ["skills": skills]])
        }
        if type == "WORKSPACE_REQUEST", let op = frame["op"] as? String,
           ["workspace.get", "git.repoBranchCatalog", "git.changeTarget"].contains(op),
           let result = try await startReply?(JSONDecoder().decode(CloudJSONValue.self, from: Data(text.utf8))) {
            let answer = try JSONSerialization.jsonObject(with: JSONEncoder().encode(result))
            return push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": op, "result": answer])
        }
        if type == "WORKSPACE_REQUEST", let reply = Self.listAnswer(frame, answered, features) { return push(reply) }
        switch type {
        case "WORKSPACE_REQUEST" where FixtureTransport.stopScenario == .newer && frame["op"] as? String == "messages.window":
            push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": "messages.window",
                  "result": ["messages": []]])
        case "WORKSPACE_REQUEST" where Self.liveRows && frame["op"] as? String == "messages.window":
            guard (frame["params"] as? [String: Any])?["chatId"] as? String == "chat-7", !answered.contains("checks") else { return }
            answered.insert("checks")
            push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": "messages.window",
                  "result": ["messages": Self.checks(finished: true), "messageFeed": ["epoch": "run", "sequence": 4]]])
            feed.finish()
        case "WORKSPACE_REQUEST" where FixtureDock.stream && ["messages.window", "messages.changes"].contains(frame["op"] as? String ?? ""):
            guard let op = frame["op"] as? String, (frame["params"] as? [String: Any])?["chatId"] as? String == "chat-1" else { return }
            let step = await OpeningReplies.shared.step
            push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": op,
                  "result": try FixtureDock.messages(op, step: step)])
            if step < 3 {
                Task { [weak self] in
                    await OpeningReplies.shared.wait(for: step + 1)
                    self?.push(["type": "DB_CHANGED", "kinds": ["messages"], "chatIds": ["chat-1"]])
                }
            }
        case "AGENT_LOAD_SESSION" where chat == "chat-1" && (FixtureDock.agents || FixtureDock.stream):
            let step = await OpeningReplies.shared.step
            push(FixtureDock.loaded(frame["id"] as? String ?? "", active: step > 0))
            if FixtureDock.question, step > 0, !answered.contains("q:runner-question") {
                var question = Self.question
                question["chatId"] = chat
                push(question)
            }
        case "AGENT_LOAD_SESSION" where chat == "chat-1" && ProcessInfo.processInfo.arguments.contains("-fixture-dock-tasks"):
            var tasks = [["taskId": "run", "taskType": "local_bash", "name": "Run tests"]]
            if ProcessInfo.processInfo.arguments.contains("-fixture-long-task-list") {
                for n in 2...8 { tasks.append(["taskId": "run-\(n)", "taskType": "local_bash", "name": "Run suite \(n)"]) }
            }
            push(["type": "AGENT_SESSION_LOADED", "requestId": frame["id"] as? String ?? "", "agentId": "claude",
                  "executionId": "run", "sessionId": "run", "promptActive": true,
                  "response": ["backgroundTasks": ["tasks": tasks, "waiting": false] as [String: Any]]])
        case "AGENT_LOAD_SESSION" where chat == "chat-5" && arguments.contains("-fixture-commands"):
            push(["type": "AGENT_SESSION_LOADED", "requestId": frame["id"] as? String ?? "", "agentId": "claude",
                  "executionId": "next", "sessionId": "next", "promptActive": false,
                  "response": ["executionId": "next", "sessionId": "next"]])
        case "WORKSPACE_REQUEST" where arguments.contains("-fixture-commands") &&
                frame["op"] as? String == "tools.session.repositoryInventory":
            push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": "tools.session.repositoryInventory",
                  "result": ["state": "ready", "entries": [], "groups": [["kind": "mcp", "state": "ready", "entries": []]]]])
        case "AGENT_LOAD_SESSION" where FixtureTransport.toolsExample != nil:
            push(["type": "AGENT_ERROR", "requestId": frame["id"] as? String ?? "", "agentId": "claude",
                  "code": "session-expired", "message": "No live execution for this conversation."])
        case "AGENT_LOAD_SESSION" where chat == "chat-1" && FixtureTrouble.chosen != nil:
            if let trouble = FixtureTrouble.chosen { push(trouble.loaded(request: frame["id"] as? String ?? "")) }
        case "AGENT_COMPACT" where FixtureTrouble.chosen?.canCompact == true:
            answered.insert("compact")
        case "AGENT_LOAD_SESSION" where chat == "chat-7":
            guard !Self.liveRows else { return }
            if Self.answerForm || Self.answerChoice || Self.skipSecret {
                if !answered.contains("q:runner-question") { push(Self.answerForm ? Self.form : Self.question) }
                return
            }
            if elsewhere {
                if !answered.contains("p:delete-runner") { push(Self.approval) }
                return
            }
            if lostQuestion {
                push(["type": "AGENT_SESSION_LOADED", "agentId": "codex", "sessionId": "exec-7",
                      "executionId": "exec-7", "promptActive": true])
                guard !answered.contains("q:runner-question") else { return }
                var question = Self.question
                var request = question["request"] as? [String: Any] ?? [:]
                request["blocking"] = false
                request["questions"] = [["id": "route", "prompt": "Which route?", "allowOther": true, "options": []]]
                question["request"] = request
                push(question)
                return
            }
            if expired {
                guard !answered.contains("q:runner-question") else { return }
                var question = Self.question
                var request = question["request"] as? [String: Any] ?? [:]
                request["questions"] = [["id": "first", "prompt": "Which runner?", "allowOther": true, "options": []],
                                        ["id": "second", "prompt": "Which suite?", "allowOther": true, "options": []]]
                question["request"] = request
                push(question)
                return
            }
            if repeatApproval {
                var approval = Self.approval
                if answered.contains("p:delete-runner") { approval["permissionId"] = "next-run" }
                push(approval)
                return
            }
            if let actor = FixtureTransport.sharedActor {
                push(["type": "AGENT_SESSION_LOADED", "agentId": "claude", "sessionId": "exec-7",
                      "executionId": "exec-7", "promptActive": true])
                if !answered.contains("q:runner-question") { push(Self.question) }
                push(["type": "AGENT_SESSION_UPDATE", "agentId": "claude", "chatId": chat, "executionId": "exec-7",
                      "notification": ["sessionId": "exec-7", "update": ["sessionUpdate": "turn_state", "turnId": "turn",
                                                                         "state": "running", "startedAt": 1, "actingUserId": actor]]])
                return
            }
            if !answered.contains("q:runner-question") { push(Self.question) }
            if !answered.contains("p:delete-runner") { push(Self.approval) }
        case "AGENT_LOAD_SESSION" where chat == "chat-5" && ProcessInfo.processInfo.arguments.contains("-fixture-context-kept"):
            push(["type": "AGENT_SESSION_LOADED", "requestId": frame["id"] as? String ?? "", "agentId": "claude",
                  "executionId": "run", "sessionId": "run", "promptActive": false, "response": ["executionId": "run", "sessionId": "run"]])
            if !answered.contains("context") {
                answered.insert("context")
                Task {
                    try? await Task.sleep(for: .milliseconds(500))
                    push(["type": "AGENT_SESSION_UPDATE", "chatId": chat, "agentId": "claude", "executionId": "run",
                          "notification": ["sessionId": "run", "update": ["sessionUpdate": "usage_update", "used": 124000, "size": 200000]]])
                }
            }
        case "AGENT_QUESTION_RESPONSE", "AGENT_PERMISSION_RESPONSE":
            let question = type == "AGENT_QUESTION_RESPONSE"
            let id = (question ? frame["questionId"] : frame["permissionId"]) as? String ?? ""
            if question, Self.answerForm || Self.answerChoice || Self.skipSecret {
                guard chat == "chat-7", id == "runner-question", Self.expectedAnswer(frame) else { return }
            }
            answered.insert((question ? "q:" : "p:") + id)
            if question && lostQuestion { feed.finish(); return }
            if elsewhere {
                push(["type": "AGENT_PERMISSION_SETTLED", "agentId": "claude", "chatId": chat, "permissionId": id,
                      "sessionId": "exec-7", "executionId": "exec-7", "permission": ["state": "denied"],
                      "result": ["reason": "answered", "replyId": "other-device"]])
                return
            }
            if expired {
                push(["type": "AGENT_QUESTION_SETTLED", "agentId": "claude", "chatId": chat, "questionId": id,
                      "outcome": ["outcome": "dismissed"], "result": ["reason": "expired"]])
                return
            }
            push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": type,
                  "result": ["accepted": true]])
            let outcome = Self.skipSecret ? "dismissed" : Self.declineForm ? "declined" : "answered"
            push(question ? ["type": "AGENT_QUESTION_SETTLED", "chatId": chat, "questionId": id, "outcome": outcome]
                          : ["type": "AGENT_PERMISSION_SETTLED", "chatId": chat, "permissionId": id, "outcome": "selected"])
            if repeatApproval, id == "next-run" { push(Self.question) }
        case "WORKSPACE_REQUEST" where FixtureTransport.changeCount || FixtureDock.agents:
            if frame["op"] as? String == "file.read" {
                FixtureTransport.allowCountSave.continuation.finish()
                for await _ in FixtureTransport.countSaved.stream {}
            }
            if let answer = Self.changeAnswer(frame) { push(answer) }
        case "WORKSPACE_REQUEST" where newChatFiles && frame["op"] as? String == "file.read":
            guard let params = frame["params"] as? [String: Any], let path = params["path"] as? String,
                  let file = await uploads.file(path) else { throw ShellError.missingFixture }
            var result: [String: Any] = ["path": path, "bytes": file.bytes.count]
            if file.type.hasPrefix("image/") {
                result["kind"] = "image"
                result["dataUrl"] = "data:\(file.type);base64," + file.bytes.base64EncodedString()
            } else {
                result["kind"] = "text"
                result["content"] = String(decoding: file.bytes, as: UTF8.self)
            }
            push(["type": "WORKSPACE_RESPONSE", "requestId": frame["id"] as? String ?? "", "op": "file.read", "result": result])
        case "WORKSPACE_REQUEST" where frame["op"] as? String == "attachment.write"
            && (shareUploads || pullWorkspace || newChatFiles || FixtureTransport.uploadAfterNext || FixtureTransport.fullPhoto || FixtureTransport.reviews
                || FixtureTransport.quoteBack || StartUploadProbe.enabled
                || ProcessInfo.processInfo.arguments.contains("-fixture-new-attachments")):
            if FixtureTransport.resumeFile { return try writePart(frame) }
            let request = try JSONDecoder().decode([String: CloudJSONValue].self, from: Data(text.utf8))
            let reply = try await uploads.reply(request, keepFile: newChatFiles)
            if StartUploadProbe.enabled, let params = request["params"]?.objectValue,
               case .string(let chunk) = params["resume"]?.objectValue?["chunk"] ?? params["base64"], !chunk.isEmpty {
                await StartUploadProbe.shared?.hold()
            }
            feed.yield(reply)
        default: break
        }
    }

    func close() { feed.finish() }

    private static let skipSecret = ProcessInfo.processInfo.arguments.contains("-fixture-skip-secret")
    private static let answerChoice = ProcessInfo.processInfo.arguments.contains("-fixture-answer-choice")
    private static let declineForm = ProcessInfo.processInfo.arguments.contains("-fixture-decline-form")
    private static let answerForm = declineForm || ProcessInfo.processInfo.arguments.contains("-fixture-answer-form")

    static var form: [String: Any] {
        var frame = question
        var request = frame["request"] as? [String: Any] ?? [:]
        request["mcpForm"] = ["server": "Tracker", "message": "Tracker needs the issue details"]
        request["allowDecline"] = true
        let fields: [[String: Any]] = [
            ["id": "title", "prompt": "Title", "mcpField": ["label": "Title"], "allowOther": true,
             "preserveFreeText": true, "options": []],
            ["id": "team", "prompt": "Team", "mcpField": ["label": "Team"], "allowOther": false,
             "options": [["id": "value:0", "label": "Web"], ["id": "value:1", "label": "Mobile"]],
             "defaultOptionIds": ["value:0"]],
            ["id": "note", "prompt": "Note", "mcpField": ["label": "Note"], "allowOther": true,
             "preserveFreeText": true, "options": [["id": "__zeros_omit__", "label": "Skip (optional)", "exclusive": true]]],
        ]
        request["questions"] = fields
        frame["request"] = request
        return frame
    }

    static func expectedAnswer(_ frame: [String: Any]) -> Bool {
        guard frame["nativeRequestId"] as? String == "native-7", frame["executionId"] as? String == "exec-7",
              let response = frame["response"] as? [String: Any], let outcome = response["outcome"] as? [String: Any] else { return false }
        if skipSecret { return outcome["outcome"] as? String == "dismissed" && outcome["answers"] == nil }
        if declineForm { return outcome["outcome"] as? String == "declined" && outcome["answers"] == nil }
        guard outcome["outcome"] as? String == "answered", let answers = outcome["answers"] as? [[String: Any]] else { return false }
        if answerChoice {
            return answers.count == 1 && answers[0]["questionId"] as? String == "runner"
                && answers[0]["selectedOptionIds"] as? [String] == ["jest"]
        }
        let expected: [[String: Any]] = [
            ["questionId": "title", "selectedOptionIds": [], "freeText": "Improve search"],
            ["questionId": "team", "selectedOptionIds": ["value:1"]],
            ["questionId": "note", "selectedOptionIds": ["__zeros_omit__"]],
        ]
        return NSArray(array: answers).isEqual(to: expected)
    }

    private static var question: [String: Any] {
        if skipSecret {
            return [
                "type": "AGENT_QUESTION_REQUEST", "agentId": "codex", "chatId": "chat-7", "questionId": "runner-question",
                "request": [
                    "sessionId": "exec-7", "questionId": "runner-question", "nativeRequestId": "native-7", "source": "native_rpc",
                    "blocking": true,
                    "questions": [["id": "access", "prompt": "Enter the key", "allowOther": true, "secret": true, "options": []]],
                ],
            ]
        }
        return [
            "type": "AGENT_QUESTION_REQUEST", "agentId": "claude", "chatId": "chat-7", "questionId": "runner-question",
            "request": [
                "sessionId": "exec-7", "questionId": "runner-question", "nativeRequestId": "native-7", "source": "native_rpc",
                "blocking": true,
                "questions": [[
                    "id": "runner", "header": "Test runner", "prompt": "Which runner should the parity tests use?",
                    "allowOther": true, "defaultOptionIds": ["vitest"],
                    "options": [
                        ["id": "vitest", "label": "Vitest", "description": "Recommended. Matches the rest of the repo."],
                        ["id": "jest", "label": "Jest", "description": "Keeps the old config."],
                    ],
                ]],
            ],
        ]
    }

    private static var approval: [String: Any] {
        [
            "type": "AGENT_PERMISSION_REQUEST", "agentId": "claude", "chatId": "chat-7", "permissionId": "delete-runner",
            "request": [
                "sessionId": "exec-7", "executionId": "exec-7",
                "toolCall": ["toolCallId": "bash-7", "title": "Bash",
                             "rawInput": ["command": ProcessInfo.processInfo.arguments.contains("-fixture-redacted-command")
                                          ? "echo [redacted]" : "rm -rf scripts/old-runner && pnpm test:parity",
                                          "description": "Deletes the old runner, then runs the parity tests."]],
                "options": [
                    ["optionId": "allow", "name": "Allow once", "kind": "allow_once"],
                    ["optionId": "always", "name": "Allow for this chat", "kind": "allow_always"],
                    ["optionId": "deny", "name": "Deny", "kind": "reject_once"],
                ],
            ],
        ]
    }
}
#endif
