import Foundation
import Testing
import ZerosCore
@testable import Zeros

private let place = ChatCacheKey.Workspace(account: FixtureTransport.account, organizationID: "22222222-2222-4222-8222-222222222222",
                                            workspaceID: SessionSampleTransport.workspaceID)

nonisolated private func value<Value: Decodable>(_ json: CloudJSONValue) throws -> Value {
    try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(json))
}

/// The words of the line above the message field and of the pull request's sheet.
@MainActor struct SessionPullRequestFaceTests {
    private typealias Face = SessionPullRequestFace

    private func face(_ stage: PullRequestStage) -> Face { .of(stage, number: 1598, base: "main") }

    @Test func eachStageHasItsWordsAndItsStep() {
        let all: [(PullRequestStage, String, String, Face.Step?, Face.Tone)] = [
            (.merged, "Merged", "Merged", .archive, .merged), (.closed, "Closed", "Closed", .archive, .bad),
            (.draft, "Draft pull request", "Draft", nil, .quiet), (.open, "Pull request open", "Open", nil, .quiet),
            (.checking, "Pull request open", "Open", nil, .quiet), (.queued(position: 3), "In merge queue", "Number 3 in the merge queue", nil, .quiet),
            (.queued(position: nil), "In merge queue", "In merge queue", nil, .quiet), (.autoMerge, "Auto-merge on", "Auto-merge on", nil, .quiet),
            (.ready(allowed: true), "Ready to merge", "Ready to merge", .merge, .good), (.ready(allowed: false), "Ready to merge", "Ready to merge", nil, .good),
            (.failed(1), "1 check failed", "1 check failed", .fix, .bad), (.failed(2), "2 checks failed", "2 checks failed", .fix, .bad),
            (.notMergeable, "Can’t be merged yet", "Can’t be merged yet", nil, .bad),
            (.waitingForApproval(1), "1 check waits for approval", "1 check waits for approval", nil, .quiet),
            (.waitingForApproval(2), "2 checks wait for approval", "2 checks wait for approval", nil, .quiet),
            (.pending(1), "1 check pending", "1 check running", nil, .quiet), (.pending(3), "3 checks pending", "3 checks running", nil, .quiet),
            (.conflicts, "Merge conflicts", "Merge conflicts", .resolve, .bad), (.behind, "Behind main", "Behind main", nil, .quiet),
            (.waitingForReview, "Waiting for review", "Waiting for review", nil, .quiet), (.blocked, "Blocked from merging", "Blocked from merging", nil, .quiet),
        ]
        for (stage, words, line, step, tone) in all {
            let face = face(stage)
            #expect(face.words == words && face.step == step && face.tone == tone, "\(stage)")
            #expect(Face.line(stage, base: "main") == line, "\(stage)")
        }
    }

    @Test func theNumberStaysWithTheStatus() {
        #expect(face(.failed(2)).number == 1598 && face(.conflicts).number == 1598)
        #expect(face(.ready(allowed: true)).number == 1598 && face(.open).number == 1598 && face(.merged).number == 1598)
    }

    @Test func changesWithoutAPullRequest() {
        #expect(Face.changes(1).words == "1 changed file" && Face.changes(4).words == "4 changed files")
        #expect(Face.changes(4).step == .create)
        #expect(Face.changes(4).offering { _ in false }.step == nil)
        #expect(Face.changes(4).offering { $0 == .create }.step == .create)
    }

    @Test func checksInTheSheet() throws {
        let checks: CloudPullRequestChecks = try value(["checks": [
            ["name": "Build", "status": "completed", "conclusion": "success", "startedAt": 0, "completedAt": 372_000, "detailsUrl": "https://example.invalid/1"],
            ["name": "Tests", "status": "in_progress", "startedAt": 100_000, "detailsUrl": "javascript:alert(1)"],
            ["name": "Scan", "status": "completed", "conclusion": "failure", "startedAt": 0, "completedAt": 20_000],
        ], "expected": [["name": "Review"]]])
        let lines = SessionCheckLine.all(checks, now: Date(timeIntervalSince1970: 340))
        #expect(lines.map(\.name) == ["Scan", "Build", "Tests", "Review"])
        #expect(lines.map(\.time) == ["20s", "6m", "4m", nil])
        #expect(lines.map(\.outcome) == [.failed, .passed, .running, .queued])
        // Only a page on the web is opened.
        #expect(lines.map { $0.page?.absoluteString } == [nil, "https://example.invalid/1", nil, nil])
        #expect(lines[3].spoken == "Review, not started")
        #expect(lines[1].spoken == "Build, passed, 6 minutes")
        #expect(SessionCheckLine(id: 0, name: "Tests", outcome: .running, seconds: 118, page: nil).spoken == "Tests, running, 1 minute")
        #expect(SessionCheckLine.all(nil, now: Date()).isEmpty)
    }

    @Test(arguments: [(0.4, nil), (1, "1s"), (59.9, "59s"), (60, "1m"), (3_599, "59m"), (3_600, "1h"), (3_905, "1h 5m")] as [(Double, String?)])
    func shortTimes(_ seconds: Double, _ time: String?) {
        #expect(SessionCheckLine(id: 0, name: "", outcome: .passed, seconds: seconds, page: nil).time == time)
    }
}

/// The words of the changes sheet and of one file.
@MainActor struct SessionChangeWordsTests {
    private func file(_ added: Int?, _ removed: Int?, _ kind: ChangedFile.Kind = .modified, old: String? = nil) -> ChangedFile {
        ChangedFile(repositoryPath: "App/Row\(added ?? 0)-\(removed ?? 0).swift", oldPath: old, kind: kind, additions: added, deletions: removed)
    }

    @Test func totals() {
        #expect(SessionChangeWords.total(WorkspaceChanges([file(6, 2), file(178, 195)])) == "2 files, 184 lines added, 197 removed")
        #expect(SessionChangeWords.total(WorkspaceChanges([file(1, 0)])) == "1 file, 1 line added")
        #expect(SessionChangeWords.total(WorkspaceChanges([file(0, 1)])) == "1 file, 1 line removed")
        #expect(SessionChangeWords.total(WorkspaceChanges([file(0, 88, .deleted)])) == "1 file, 88 lines removed")
        #expect(SessionChangeWords.total(WorkspaceChanges([file(nil, nil, .added)])) == "1 file")
        #expect(SessionChangeWords.total(WorkspaceChanges([file(4, 3), file(nil, nil, .added)])) == "2 files")
    }

    @Test func rowsForVoiceOver() {
        #expect(SessionChangeWords.spoken(file(6, 2)) == "Row6-2.swift, changed, 6 lines added, 2 removed")
        #expect(SessionChangeWords.spoken(file(nil, nil, .added)) == "Row0-0.swift, new")
        #expect(SessionChangeWords.spoken(file(0, 0, .renamed, old: "App/Old.swift")) == "Row0-0.swift, renamed, was Old.swift")
        // Moved to another folder under its own name.
        #expect(file(0, 0, .renamed, old: "Other/Row0-0.swift").oldName == nil)
        #expect(["M", "A", "D", "R", "C"] == [.modified, .added, .deleted, .renamed, .conflicted].map(SessionChangeWords.letter))
    }

    @Test func linesOfADiff() {
        let one = FileChange.Passage(lines: [.init(.context, 24, "a"), .init(.removed, 26, "  let waiting: Bool"), .init(.added, 1_026, "漢字漢字")])
        #expect(SessionDiffWords.title(one) == "Lines 24 to 1026")
        #expect(SessionDiffWords.title(FileChange.Passage(lines: [.init(.added, 5, "x")])) == "Line 5")
        #expect(SessionDiffWords.spoken(one.lines[1]) == "Line 26, removed, let waiting: Bool")
        #expect(SessionDiffWords.spoken(one.lines[0]) == "Line 24, a")
        #expect(SessionDiffWords.spoken(.init(.added, 28, "  ")) == "Line 28, added, empty")
        #expect(SessionDiffWords.digits([one]) == 4 && SessionDiffWords.digits([]) == 2)
        #expect(SessionDiffWords.longest([one])?.number == 26)
        // Four wide letters take the room of eight.
        #expect(SessionDiffWords.longest([FileChange.Passage(lines: [.init(.context, 1, "1234567"), .init(.context, 2, "漢字漢字")])])?.number == 2)
        #expect(SessionDiffWords.shown(.init(.added, 1, String(repeating: "x", count: 5_000))).count == SessionDiffWords.limit)
    }

    private func row(_ more: [String: CloudJSONValue]) async throws -> CloudWorkspaceDocument {
        try await SessionSampleTransport(SessionSample(workspace: more), base: FixtureTransport()).detail(place).workspace
    }

    @Test func aFilesPathOnTheWholeComputer() async throws {
        let row = try await row(["checkoutPath": "/workspace/zeros"])
        let full = SessionFilePath("/workspace/zeros/apps/ios/App/Row.swift", in: row)
        #expect(full.name == "Row.swift" && full.folder == "apps/ios/App" && full.inWorkspace)
        let own = SessionFilePath("App/Row.swift", in: row)
        #expect(own.path == "App/Row.swift" && own.inWorkspace)
        let outside = SessionFilePath("/tmp/README.md", in: row)
        #expect(outside.folder == "tmp" && !outside.inWorkspace)
        // The one that changed is another README.
        let changes = WorkspaceChanges([ChangedFile(repositoryPath: "README.md", kind: .modified)])
        #expect(SessionFilePath("/workspace/zeros/docs/README.md", in: row).file(in: changes) == nil)
        #expect(SessionFilePath("/workspace/zeros/README.md", in: row).file(in: changes) != nil)
        #expect(SessionFilePath("/somewhere/README.md", in: nil).file(in: changes) != nil)
    }
}

/// A pull request read from a server that says what the test wants.
@MainActor struct PullRequestWorkTests {
    private func pull(_ more: [String: CloudJSONValue] = [:]) -> CloudJSONValue {
        let fields: [String: CloudJSONValue] = ["number": 7, "state": "ready", "baseBranch": "main", "url": "https://example.invalid/7", "headSha": "aaa", "baseSha": "bbb",
                                                "mergeableState": "clean", "isMergeable": true, "canMerge": true, "allowedMergeMethods": ["squash"]]
        return .object(fields.merging(more) { $1 })
    }

    private func work(_ server: GithubScript, recorded: @escaping () -> CloudGithubRepositoryState? = { nil }) -> PullRequestWork {
        PullRequestWork(workspace: place, transport: server, now: { Date(timeIntervalSince1970: 50) }, documented: recorded)
    }

    private func recorded(_ number: Int64?, _ state: String?) throws -> CloudGithubRepositoryState {
        try value(["repositoryId": "1", "baseBranch": "main", "prNumber": number.map { .integer($0) } ?? .null, "prState": state.map { .string($0) } ?? .null,
                   "prUrl": number.map { .string("https://example.invalid/\($0)") } ?? .null])
    }

    @Test func finalDetailsComeFromTheFullRead() async throws {
        let merged = pull(["state": "merged"])
        let full = pull(["state": "merged", "body": "Changes", "authorLogin": "example", "changedFiles": 9])
        let server = GithubScript(["gh.prSync": [merged], "gh.prGet": [full], "gh.prChecks": [["checks": []]]])
        let work = work(server)
        await work.read()
        #expect(work.pull?.body == nil)
        await work.read(details: true)
        #expect(work.pull?.body == "Changes" && work.pull?.authorLogin == "example" && work.pull?.changedFiles == 9)
        #expect(work.checks?.checks.isEmpty == true)
    }

    @Test func aNewPullRequestIsFoundAndThenRead() async throws {
        let server = GithubScript(["gh.prSync": [["number": 7, "state": "ready"]], "gh.prGet": [pull()], "gh.prChecks": [["checks": [], "total": 0]]])
        let work = work(server)
        #expect(work.stage == nil && !work.none)
        await work.read()
        #expect(work.stage == .ready(allowed: true) && work.number == 7 && !work.missed && !work.loading)
        #expect(await server.ops == ["gh.prSync", "gh.prGet", "gh.prChecks", "gh.prGet"])
        // From now on its number is known.
        await work.read()
        #expect(await server.count("gh.prSync") == 1)
    }

    @Test func thereIsNone() async throws {
        let server = GithubScript(["gh.prSync": [nil]])
        var document = try recorded(3, "ready")
        let work = work(server) { document }
        // Known from the document, before GitHub is asked: it is read by its number.
        #expect(work.stage == .open && work.number == 3 && work.url?.absoluteString == "https://example.invalid/3")
        document = try recorded(3, "closed")
        #expect(work.stage == .closed)
        await work.read()
        #expect(work.none && work.stage == nil && work.number == nil && work.url == nil)
        // A newer one in the document counts, the same one doesn't.
        document = try recorded(4, "ready")
        #expect(work.stage == .open && work.number == 4)
    }

    @Test func aFailedReadKeepsWhatWasKnown() async throws {
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [["checks": []]]])
        let work = work(server)
        await work.read()
        await server.refuse("gh.prGet", CloudRefusal(status: 503, code: "unavailable"))
        await work.read()
        #expect(work.missed && work.stage == .ready(allowed: true))
        await server.refuse("gh.prGet", nil)
        // Checks that can't be read leave the rest.
        await server.refuse("gh.prChecks", CloudRefusal(status: 403, code: "forbidden"))
        await work.read()
        #expect(!work.missed && work.stage == .ready(allowed: true) && work.checks != nil)
    }

    @Test func anUnreadableCheckListCannotWarnAboutThePreviousCommit() async throws {
        let failed: CloudJSONValue = ["checks": [["name": "Build", "conclusion": "failure", "required": false]]]
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull(), pull(), pull(), pull(), pull(["headSha": "ccc"])], "gh.prChecks": [failed]])
        let work = work(server)
        await work.read()
        await server.refuse("gh.prChecks", CloudRefusal(status: 403, code: "forbidden"))
        await work.read()
        #expect(work.checks?.checks.first?.name == "Build")
        await work.read()
        #expect(work.pull?.headSha == "ccc" && work.checks == nil)
    }

    @Test(arguments: ["head", "base", "refused"])
    func aPushDuringChecksReadsThePairAgain(_ reason: String) async throws {
        let old = pull(["mergeableState": "unstable"])
        let current = pull(["headSha": reason == "base" ? "aaa" : "ccc", "baseSha": reason == "base" ? "ddd" : "bbb", "mergeableState": "blocked"])
        let stale: CloudJSONValue = reason == "refused" ? ["changed": true] : ["checks": [["name": "Old", "conclusion": "failure", "required": false]]]
        let correct: CloudJSONValue = ["checks": [["name": "New", "conclusion": "success"]]]
        let server = GithubScript(["gh.prSync": [old], "gh.prGet": [old, current], "gh.prChecks": [stale, correct]])
        let work = work(server)
        await work.read()
        #expect(work.stage == .blocked && work.pull?.headSha == (reason == "base" ? "aaa" : "ccc"))
        #expect(work.checks?.checks.map(\.name) == ["New"])
        #expect(await server.count("gh.prChecks") == 2)
    }

    @Test func twoPushesLeaveNoWarningOrMergeButton() async throws {
        let failed: CloudJSONValue = ["checks": [["name": "Old", "conclusion": "failure", "required": false]]]
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [failed]])
        let work = work(server)
        await work.read()
        #expect(work.stage == .ready(allowed: true))
        await server.refuse("gh.prChecks", CloudRefusal(status: 409, code: "github_pr_changed"))
        await work.read()
        #expect(work.checks == nil && work.stage != .ready(allowed: true) && work.missed)
        #expect(await server.count("gh.prChecks") == 3)
    }

    @Test func aClosedOneThatOpensAgain() async throws {
        let server = GithubScript(["gh.prSync": [pull(["state": "closed"]), pull()], "gh.prGet": [pull()], "gh.prChecks": [["checks": []]]])
        let work = work(server)
        await work.read()
        #expect(work.stage == .closed)
        await work.read()
        #expect(work.stage == .ready(allowed: true))
    }

    @Test func itAsksLessOftenOnceNothingMoves() async throws {
        let checking = pull(["mergeableState": "unknown"])
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [checking, checking, pull(), pull(), pull(["state": "merged"])], "gh.prChecks": [["checks": []]]])
        let work = work(server)
        #expect(work.pause(after: 0) == .seconds(300))
        await work.read()
        #expect(work.stage == .checking)
        #expect([0, 1, 2, 3].map(work.pause) == [.seconds(5), .seconds(10), .seconds(20), .seconds(60)])
        await work.read()
        #expect(work.pause(after: 0) == .seconds(60))
        await work.read()
        #expect(work.stage == .merged && work.pause(after: 0) == nil)
        // Merged is the end: following it reads once and stops.
        await work.follow()
        #expect(work.stage == .merged)
    }

    @Test(arguments: ["headSha", "baseSha", "baseBranch", "number", "permission", "conflict", "unchanged"])
    func readyRequiresTheSameDraftAndPermission(_ change: String) async throws {
        let draft = pull(["state": "draft"])
        let fresh = change == "conflict" ? pull(["state": "draft", "mergeableState": "dirty", "isMergeable": false])
            : pull(["state": "draft", change: change == "number" ? 8 : "different"])
        let server = GithubScript(["gh.prSync": [draft], "gh.prGet": [draft, draft, fresh], "gh.prChecks": [["checks": []]],
                                   "gh.prMarkReady": [pull()]], authority: [
            "repositoryId": "1", "repository": "example/api", "branch": "topic", "baseBranch": "main",
            "connectionGeneration": "2", "contextRevision": "3",
        ])
        let work = work(server)
        await work.read()
        var looked = false
        let sent = await work.markReady {
            defer { looked = true }
            return !looked || change != "permission"
        }
        #expect(sent == (change == "unchanged"))
        #expect(await server.count("gh.prMarkReady") == (sent ? 1 : 0))
    }

    @Test func activityUsesShortAges() {
        let now = Date(timeIntervalSince1970: 10_000)
        #expect(ActivityDate.label(2_800_000, now: now, comment: false) == "2h")
        #expect(ActivityDate.label(6_100_000, now: now, comment: true) == "1h ago")
    }

    @Test func checkLogWidthIncludesTheLongerMonospacedLine() {
        let accented = String(repeating: "é", count: 100)
        let wider = String(repeating: "x", count: 150)
        let output = CheckOutput(accented + "\n" + wider)
        #expect(output.longest == wider)
    }

    @Test func logsOnlyOpenForActionsAndDropTheTimestamp() throws {
        let checks: CloudPullRequestChecks = try value(["checks": [
            ["name": "External", "checkRunId": 8], ["name": "Missing", "rerunnable": true],
            ["name": "Test", "checkRunId": 9, "rerunnable": true],
        ]])
        #expect(SessionCheckLine.all(checks, now: Date()).compactMap(\.job) == [9])
        let log = CheckOutput("2026-01-01T12:34:56.1234567Z ##[error]Failed\r\nnext\n")
        #expect(log.text == "Failed\nnext")
        #expect(log.lines.first?.error == true)
    }

    /// As GitHub Actions writes it: commands in color, and a pair of marks around every step.
    @Test func logsShowNeitherColorCodesNorTheMarksAroundASection() {
        let log = CheckOutput("""
        2026-01-01T12:34:56.1Z ##[group]Run npm test
        2026-01-01T12:34:56.1Z \u{1B}[36;1mnpm test\u{1B}[0m
        2026-01-01T12:34:56.1Z ##[endgroup]
        2026-01-01T12:34:57.1Z \u{1B}[31mError:\u{1B}[39m expected 2
        2026-01-01T12:34:57.1Z ##[warning]Node 20 is old
        2026-01-01T12:34:58.1Z ##[error]Process completed with exit code 1.

        """)
        #expect(log.text == "Run npm test\nnpm test\nError: expected 2\nNode 20 is old\nProcess completed with exit code 1.")
        #expect(log.lines.map(\.error) == [false, false, true, false, true])
    }

    @Test func retargetingTheSameCommitInvalidatesAnOpenConfirmation() async throws {
        let old = pull(["baseBranch": "main"])
        let next = pull(["baseBranch": "release"])
        let server = GithubScript(["gh.prSync": [old], "gh.prGet": [old, old, next], "gh.prChecks": [["checks": []]], "gh.prMerge": [[:]]])
        let work = work(server)
        await work.read()
        let confirmed = try #require(work.reviewRevision)
        await work.read()
        #expect(work.reviewRevision != confirmed)
        let merged = await work.merge { work.reviewRevision == confirmed }
        #expect(!merged)
        #expect(await server.count("gh.prMerge") == 0)
    }

    @Test(arguments: [false, true])
    func retargetNeedsNewConsentButDoesNotChangeTheCheckoutBase(_ draft: Bool) async throws {
        let state: CloudJSONValue = draft ? "draft" : "ready"
        let initial = pull(["state": state])
        let retargeted = pull(["state": state, "baseBranch": "release"])
        let server = GithubScript(["gh.prSync": [initial], "gh.prGet": [initial, initial, retargeted], "gh.prChecks": [["checks": []]],
                                   "gh.prMarkReady": [pull(["baseBranch": "release"])], "gh.prMerge": [[:]]])
        let sample = SessionSample(workspace: ["repository": "example/api", "branch": "topic", "baseBranch": "main",
                                               "github": ["repositoryId": "1", "branch": "topic", "baseBranch": "main"]])
        let row = try await SessionSampleTransport(sample, base: FixtureTransport()).detail(place).workspace
        let work = PullRequestWork(workspace: place, repository: "example/api", transport: server, now: Date.init) { nil }
        work.changes = ChangesWork(workspaceID: place.workspaceID, document: { row }) { _, _ in throw ShellError.missingFixture }
        await work.read()
        let first = try #require(work.reviewRevision)
        let op = draft ? "gh.prMarkReady" : "gh.prMerge"
        func confirm(_ revision: ReviewRevision) async -> Bool {
            if draft { return await work.markReady { work.reviewRevision == revision } }
            return await work.merge { work.reviewRevision == revision }
        }
        #expect(await !confirm(first))
        let refreshed = try #require(work.reviewRevision)
        #expect(refreshed.target == "release" && refreshed.base == first.base && refreshed.head == first.head)
        #expect(refreshed.checkout?.baseBranch == "main" && refreshed.authority == first.authority)
        #expect(await !confirm(first))
        let original = try #require(first.authority)
        await server.changeAuthority(.object(original.fields.merging(["baseBranch": "release"]) { $1 }))
        await work.read()
        let wrongCheckout = try #require(work.reviewRevision)
        #expect(await !confirm(wrongCheckout))
        #expect(await server.count(op) == 0)
        await server.changeAuthority(.object(original.fields))
        await work.read()
        let confirmed = try #require(work.reviewRevision)
        #expect(confirmed == refreshed)
        #expect(await confirm(confirmed))
        let writes = await server.calls.filter { $0.op.rawValue == op }
        #expect(writes.count == 1 && writes.first?.repository == "example/api" && writes.first?.expected == first.authority)
    }

    @Test func aFailedCheckRefreshCannotOpenACachedLog() async throws {
        let jobs: CloudJSONValue = ["checks": [["name": "Tests", "checkRunId": 9, "rerunnable": true, "conclusion": "failure"]]]
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [jobs]])
        let work = work(server)
        await work.read()
        let revision = try #require(work.reviewRevision)
        #expect(work.hasLog(9, at: revision))
        await server.refuse("gh.prChecks", CloudRefusal(status: 403, code: "forbidden"))
        await work.read()
        #expect(!work.hasLog(9, at: revision))
        let log = CheckLogRead()
        await log.load(work, revision: revision, job: 9, failed: true, transport: server) { true }
        #expect(log.finished && log.output == nil)
        #expect(await server.count("gh.prCheckLog") == 0)
    }

    @Test func aMissedRefreshOrLostAccessPreventsLogReads() async throws {
        let jobs: CloudJSONValue = ["checks": [["name": "Tests", "checkRunId": 9, "rerunnable": true, "conclusion": "failure"]]]
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [jobs]])
        let work = work(server)
        await work.read()
        let revision = try #require(work.reviewRevision)
        let log = CheckLogRead()
        await log.load(work, revision: revision, job: 9, failed: true, transport: server) { false }
        #expect(log.finished && log.output == nil)
        await server.refuse("gh.prGet", CloudRefusal(status: 503, code: "unavailable"))
        await work.read()
        let missed = CheckLogRead()
        await missed.load(work, revision: revision, job: 9, failed: true, transport: server) { true }
        #expect(missed.finished && missed.output == nil)
        #expect(await server.count("gh.prCheckLog") == 0)
        #expect(await server.count("gh.prCheckAnnotations") == 0)
    }

    @Test(arguments: ["timeout", "access", "expired", "success", "no reason"])
    func logReadsFinishAndPublishOnlyWhileAllowed(_ mode: String) async throws {
        let jobs: CloudJSONValue = ["checks": [["name": "Tests", "checkRunId": 9, "rerunnable": true, "conclusion": "failure"]]]
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [jobs],
                                   "gh.prCheckLog": [["log": "error: failed", "truncated": false]],
                                   "gh.prCheckAnnotations": [["reason": "Missing file"]]])
        let work = work(server)
        await work.read()
        let revision = try #require(work.reviewRevision)
        let log = CheckLogRead()
        if mode == "timeout" { await server.timeOut() }
        if mode == "no reason" { await server.refuse("gh.prCheckAnnotations", CloudRefusal(status: 503, code: "github_unavailable")) }
        var allowed = true
        await log.load(work, revision: revision, job: 9, failed: true, transport: server) {
            defer {
                if mode == "access" { allowed = false }
                if mode == "expired" { log.expire() }
            }
            return allowed
        }
        #expect(log.finished)
        #expect(log.output?.text == (["success", "no reason"].contains(mode) ? "error: failed" : nil))
        #expect(log.reason == (mode == "success" ? "Missing file" : nil))
        #expect(await server.count("gh.prCheckLog") == 1)
    }

    @Test(arguments: ["repository", "branch", "connectionGeneration", "contextRevision", "repositoryId", "baseBranch", "permission", "same"])
    func confirmationChecksTheSelectedRepositoryAndFreshAuthority(_ change: String) async throws {
        let initial: [String: CloudJSONValue] = ["repository": "example/api", "repositoryId": "1", "branch": "topic", "baseBranch": "main",
                                                 "connectionGeneration": "2", "contextRevision": "3"]
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [["checks": []]], "gh.prMerge": [[:]]],
                                  authority: .object(initial))
        let work = PullRequestWork(workspace: place, repository: "example/api", transport: server, now: Date.init) { nil }
        await work.read()
        let revision = try #require(work.reviewRevision)
        if initial[change] != nil {
            var changed = initial
            changed[change] = "different"
            await server.changeAuthority(.object(changed))
        }
        var first = true
        let sent = await work.merge {
            defer { first = false }
            return work.reviewRevision == revision && (first || change != "permission")
        }
        #expect(sent == (change == "same"))
        let writes = await server.calls.filter { $0.op == .merge }
        #expect(writes.count == (sent ? 1 : 0))
        #expect(writes.allSatisfy { $0.repository == "example/api" && $0.expected?.fields == initial })
    }

    @Test func mergingSendsWhatWasJustRead() async throws {
        let merged = pull(["state": "merged"])
        let server = GithubScript(["gh.prSync": [pull(), merged], "gh.prGet": [pull()], "gh.prChecks": [["checks": []]], "gh.prMerge": [["merged": true]]])
        let work = work(server)
        await work.read()
        #expect(await work.merge())
        #expect(work.stage == .merged && work.refusal == nil && !work.merging)
        let calls = await server.calls.filter { $0.op == .merge }
        let sent: CloudJSONValue = try value(try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(try #require(calls.first))))
        #expect(calls.count == 1)
        #expect(sent == ["op": "gh.prMerge", "params": ["prNumber": 7, "headSha": "aaa", "baseSha": "bbb", "method": "squash"], "expected": ["repositoryId": "1", "repository": "example/api", "branch": "topic", "baseBranch": "main", "connectionGeneration": "2", "contextRevision": "3"]])
    }

    @Test func anAnswerFromBeforeTheMergeDoesNotTakeItBack() async throws {
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [["checks": []]], "gh.prMerge": [[:]]])
        let work = work(server)
        await work.read()
        #expect(await work.merge())
        #expect(work.stage == .merged)
    }

    @Test func aPullRequestThatChangedIsNotMerged() async throws {
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull(), pull(), pull(["headSha": "ccc"])], "gh.prChecks": [["checks": []]], "gh.prMerge": [[:]]])
        let work = work(server)
        await work.read()
        #expect(await !work.merge())
        #expect(work.refusal == "The pull request has changed. Look at it again first.")
        #expect(await server.count("gh.prMerge") == 0)
        // Now that you saw it, it can be.
        #expect(await work.merge())
        #expect(work.refusal == nil)
    }

    @Test func oneThatIsNotReadyIsNotMerged() async throws {
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull(), pull(), pull(["mergeableState": "blocked"])], "gh.prChecks": [["checks": []]], "gh.prMerge": [[:]]])
        let work = work(server)
        await work.read()
        #expect(await !work.merge())
        #expect(work.refusal == "GitHub doesn’t allow the merge right now.")
        #expect(await server.count("gh.prMerge") == 0)
        #expect(work.stage == .blocked)
    }

    @Test func aMergeThatNobodyAnsweredSaysSo() async throws {
        let server = GithubScript(["gh.prSync": [pull()], "gh.prGet": [pull()], "gh.prChecks": [["checks": []]]])
        let work = work(server)
        await work.read()
        #expect(await !work.merge())
        #expect(work.refusal == "Zeros didn’t answer. Look at the pull request before you try again.")
        await server.refuse("gh.prMerge", CloudRefusal(status: 403, code: "forbidden"))
        #expect(await !work.merge())
        #expect(work.refusal == "You can’t merge in this repository.")
    }
}

/// The changed files of a workspace whose computer answers what the test wants.
@MainActor struct ChangesWorkTests {
    /// Requests by name and file, and what each is answered.
    @MainActor private final class Computer {
        var answers: [String: CloudJSONValue]
        var asleep = false
        private(set) var asked: [(op: String, params: [String: CloudJSONValue])] = []

        init(_ answers: [String: CloudJSONValue]) { self.answers = answers }

        func ask(_ op: String, _ params: [String: CloudJSONValue]) async throws -> CloudJSONValue {
            asked.append((op, params))
            if asleep { throw WorkspaceRequestFailure.asleep }
            var name = op
            for key in ["repository", "filePath", "path"] { if case .string(let part)? = params[key] { name += " " + part } }
            guard let answer = answers[name] else { throw ShellError.missingFixture }
            return answer
        }
    }

    private func document(_ more: [String: CloudJSONValue] = [:]) async throws -> CloudWorkspaceDocument {
        let fields: [String: CloudJSONValue] = ["baseBranch": "develop", "github": nil]
        return try await SessionSampleTransport(SessionSample(workspace: fields.merging(more) { $1 }), base: FixtureTransport()).detail(place).workspace
    }

    private func work(_ computer: Computer, _ document: CloudWorkspaceDocument) -> ChangesWork {
        ChangesWork(workspaceID: "w", document: { document }, ask: computer.ask)
    }

    private static let list: CloudJSONValue = ["hunks": [], "summary": true, "files": [
        ["path": "App/Row.swift", "status": "modified", "additions": 1, "deletions": 1],
        ["path": "logo.png", "status": "added", "binary": true],
    ]]
    private static let hunks: CloudJSONValue = ["hunks": [["filePath": "App/Row.swift", "oldStart": 3, "newStart": 3, "body": "-a\n+b"]]]

    @Test func newWorkExcludesTheMergedDiffAndNeverReadsWhileAsleep() async throws {
        let computer = Computer(["git.changeCounts": ["uncommitted": 1], "git.status": ["untracked": []], "git.diff": Self.list,
                                 "git.log": ["commits": [["sha": "merged", "parents": []]]]])
        let asleep = work(computer, try await document(["state": "stopped"]))
        #expect(await asleep.submission(after: "merged", in: nil, base: "main") == nil)
        #expect(computer.asked.isEmpty)
        let awake = work(computer, try await document(["state": "running"]))
        let new = await awake.submission(after: "merged", in: nil, base: "main")
        #expect(new?.changes.additions == 1)
        #expect(computer.asked.last(where: { $0.op == "git.diff" })?.params["mode"] == "worktree-vs-head")
    }

    @Test(arguments: ["edits", "another pull", "join", "no turn", "cancel"])
    func aTurnRefreshesTheMergedComparisonOnTheSameBranch(_ scenario: String) async throws {
        let row = try await document(["repository": "example/api", "branch": "topic", "baseBranch": "main"])
        let merged: CloudJSONValue = ["number": 7, "state": "merged", "headSha": "tip", "baseSha": "base"]
        let next: CloudJSONValue = scenario == "another pull" ? ["number": 8, "state": "closed"] : merged
        let server = GithubScript(["gh.prSync": [merged, next], "gh.prGet": [merged], "gh.prChecks": [["checks": []]]])
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        var diffs = 0
        let work = WorkspaceWork(workspace: place, transport: server, now: Date.init, saved: nil, saves: SerialSaves(),
                                 document: { row }, mayReadGit: { true }) { op, _ in
            switch op {
            case "git.changeCounts": return ["uncommitted": 1]
            case "git.log": return ["commits": [["sha": "tip", "parents": []]]]
            case "git.status": return ["untracked": []]
            case "git.diff":
                diffs += 1
                if diffs == 1 {
                    for await _ in gate.stream {}
                    return ["hunks": [], "files": [["path": "Old.swift", "status": "modified", "additions": 1]]]
                }
                return ["hunks": [], "files": [["path": "New.swift", "status": "modified", "additions": 20, "deletions": 4]]]
            default: throw ShellError.missingFixture
            }
        }
        let pull = try #require(work.pull)
        let before = ContinuousClock.now
        let sheet = Task.immediate { await pull.read(details: true) }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while diffs == 0, ContinuousClock.now < deadline { await Task.yield() }
        try #require(diffs == 1)
        let ended: ContinuousClock.Instant? = scenario == "no turn" ? nil : scenario == "join" ? before : .now
        let follow = Task.immediate { await pull.follow(after: ended) }
        if scenario == "cancel" { follow.cancel() }
        gate.continuation.finish()
        await sheet.value
        await follow.value
        #expect(await server.count("gh.prSync") == (scenario == "edits" || scenario == "another pull" ? 2 : 1))
        #expect(diffs == (scenario == "edits" ? 2 : 1))
        if scenario == "another pull" {
            #expect(pull.number == 8 && pull.stage == .closed && pull.submission == nil)
        } else {
            let count = scenario == "edits" ? 20 : 1
            #expect(work.statusTotals(for: pull, in: row, isViewOnly: false).added == count)
            #expect(work.changes.files(for: pull)?.files.first?.path == (scenario == "edits" ? "New.swift" : "Old.swift"))
        }
    }

    @Test(arguments: [true, false])
    func mixedNewWorkUsesOneComparisonForTotalsAndFileContents(_ squashed: Bool) async throws {
        let row = try await document(["state": "running"])
        let combined: CloudJSONValue = ["hunks": [], "files": [
            ["path": "Committed", "status": "added", "additions": 3, "deletions": 0],
            ["path": "Both", "status": "modified", "additions": 2, "deletions": 1],
            ["path": "Dirty", "status": "modified", "additions": 4, "deletions": 2],
        ]]
        var page = false
        let work = ChangesWork(workspaceID: "w", document: { row }) { op, params in
            switch op {
            case "git.changeCounts": return ["uncommitted": 2]
            case "git.log":
                if squashed && params["ref"] != nil {
                    return ["commits": [["sha": "tip", "parents": ["merged"]], ["sha": "merged", "parents": ["old"]]]]
                }
                return ["commits": [["sha": "tip", "parents": ["merged"]]]]
            case "git.status": return ["untracked": []]
            case "git.diff":
                if params["mode"] == "refs" { return Self.list }
                let floor: CloudJSONValue = squashed ? "merged" : "origin/main"
                #expect(params["base"] == floor && params["mode"] == "worktree-vs-base" && params["head"] == nil)
                if params["filePath"] == "Both" { page = true; return Self.hunks }
                return params["base"] == floor ? combined : Self.list
            default: throw ShellError.missingFixture
            }
        }
        let result = try #require(await work.submission(after: "merged", in: nil, base: "main"))
        #expect(result.changes.files.count == 3)
        #expect(result.changes.additions == 9 && result.changes.deletions == 3)
        let both = try #require(result.changes.files.first { $0.path == "Both" })
        await work.load(both, comparison: result.comparison)
        #expect(page)
    }

    @Test(arguments: [true, false])
    func squashedWorkExcludesIntegratedTargetChangesButKeepsTopicEdits(_ integrated: Bool) async throws {
        let row = try await document(["state": "running"])
        let tip: CloudJSONValue = ["sha": "tip", "parents": ["integration"]]
        let other: CloudJSONValue = integrated ? "upstream" : "side"
        let integration: CloudJSONValue = ["sha": "integration", "parents": ["merged", other]]
        let side: CloudJSONValue = ["sha": "side", "parents": ["merged"]]
        let floor: CloudJSONValue = integrated ? "origin/main" : "merged"
        let upstream: CloudJSONValue = ["sha": "upstream", "parents": ["squash"]]
        let squash: CloudJSONValue = ["sha": "squash", "parents": ["old"]]
        let merged: CloudJSONValue = ["sha": "merged", "parents": ["old"]]
        let committed: CloudJSONValue = ["path": "Committed", "status": "added", "additions": 3, "deletions": 0]
        let dirty: CloudJSONValue = ["path": "Dirty", "status": "modified", "additions": 1, "deletions": 1]
        let both: CloudJSONValue = ["path": "Both", "status": "added", "additions": 2, "deletions": 0]
        let unrelated: CloudJSONValue = ["path": integrated ? "Upstream" : "AlreadyMerged", "status": "added", "additions": 10, "deletions": 0]
        var opened = false
        let work = ChangesWork(workspaceID: "w", document: { row }) { op, params in
            switch op {
            case "git.changeCounts": return ["uncommitted": 2]
            case "git.log":
                if params["base"] != nil { #expect(params["ref"] == "tip") }
                if params["base"] == "origin/main" {
                    return ["commits": integrated ? [tip, integration, merged] : [tip, integration, merged, side]]
                }
                if !integrated { return ["commits": [tip, integration, side]] }
                if params["base"] == "merged" { return ["commits": [tip, integration, upstream, squash]] }
                return ["commits": [tip, integration, merged, upstream, squash]]
            case "git.status": return ["untracked": []]
            case "git.diff":
                if params["mode"] == "refs" { return ["files": [committed, both]] }
                if params["filePath"] == "Both" {
                    opened = true
                    #expect(params["base"] == floor)
                    return Self.hunks
                }
                #expect(params["mode"] == "worktree-vs-base")
                if params["base"] != floor { return ["files": [committed, both, dirty, unrelated]] }
                return ["files": [committed, both, dirty]]
            default: throw ShellError.missingFixture
            }
        }
        let submission = try #require(await work.submission(after: "merged", in: nil, base: "main"))
        #expect(submission.changes.files.map(\.path) == ["Both", "Committed", "Dirty"])
        #expect(submission.changes.additions == 6 && submission.changes.deletions == 1)
        let file = try #require(submission.changes.file(at: "Both"))
        await work.load(file, comparison: submission.comparison)
        #expect(opened)
    }

    @Test func aChangedTipCannotPublishMixedTotals() async throws {
        let row = try await document(["state": "running"])
        let work = ChangesWork(workspaceID: "w", document: { row }) { op, params in
            switch op {
            case "git.changeCounts": return ["uncommitted": 1]
            case "git.log":
                if params["limit"] == 1 { return ["commits": [["sha": "moved"]]] }
                return ["commits": [["sha": "tip", "parents": ["merged"]]]]
            case "git.status": return ["untracked": []]
            case "git.diff": return Self.list
            default: throw ShellError.missingFixture
            }
        }
        #expect(await work.submission(after: "merged", in: nil, base: "main") == nil)
    }

    @Test(arguments: ["turn", "join", "branch", "sleep", "cancel", "permission"])
    func aTurnCannotFinishWithAnEarlierRead(_ outcome: String) async throws {
        var row: CloudWorkspaceDocument? = try await document()
        let gate = AsyncStream<Void>.makeStream()
        defer { gate.continuation.finish() }
        var reads = 0
        let changes = ChangesWork(workspaceID: "w", document: { row }) { op, _ in
            if op == "git.status" { return ["untracked": []] }
            reads += 1
            let added = reads == 1 ? 1 : 20
            if reads == 1 { for await _ in gate.stream {} }
            return ["hunks": [], "files": [["path": "List.swift", "status": "modified", "additions": .integer(Int64(added))]]]
        }
        let before = ContinuousClock.now
        let first = Task.immediate { await changes.load() }
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while reads == 0, ContinuousClock.now < deadline { await Task.yield() }
        try #require(reads == 1)
        let sheet = Task.immediate { await changes.refresh() }
        let ended = outcome == "join" ? before : ContinuousClock.now
        let follow = Task.immediate { await changes.load(again: true, after: ended) }
        switch outcome {
        case "branch": row = try await document(["branch": "other"])
        case "sleep": row = try await document(["state": "stopped"])
        case "permission": row = nil
        case "cancel": follow.cancel()
        default: break
        }
        gate.continuation.finish()
        await first.value
        await sheet.value
        await follow.value
        #expect(reads == (outcome == "turn" ? 2 : 1))
        if outcome == "turn" { #expect(changes.pillLines.added == 20) }
    }

    @Test(arguments: ["branch", "baseBranch", "repository"])
    func aDifferentCheckoutCannotSupplyReviewTotals(_ field: String) async throws {
        var fields: [String: CloudJSONValue] = ["repository": "example/api", "branch": "topic", "baseBranch": "main"]
        var current = try await document(fields)
        let review: CloudJSONValue = ["number": 7, "state": "ready", "headSha": "aaa", "baseSha": "bbb",
                                      "changedFiles": 4, "additions": 149, "deletions": 105]
        let server = GithubScript(["gh.prSync": [review], "gh.prGet": [review], "gh.prChecks": [["checks": []]]])
        let work = WorkspaceWork(workspace: place, transport: server, now: Date.init, saved: nil, saves: SerialSaves(),
                                 document: { current }, mayReadGit: { true }) { op, _ in
            if op == "git.status" { return ["untracked": []] }
            return ["hunks": [], "files": [["path": "List.swift", "status": "modified", "additions": 20, "deletions": 4]]]
        }
        let pull = try #require(work.pull)
        await pull.read()
        #expect(work.statusTotals(for: pull, in: current, isViewOnly: false).added == 149)
        fields[field] = field == "repository" ? "example/web" : "other"
        current = try await document(fields)
        await work.changes.load(again: true)
        #expect(work.changes.pillLines == SessionPillLines(added: 20, removed: 4))
        #expect(work.statusTotals(for: pull, in: current, isViewOnly: false) == .unknown)
        await server.timeOut()
        await pull.read()
        #expect(pull.missed)
        #expect(work.statusTotals(for: pull, in: current, isViewOnly: false) == .unknown)
        fields["state"] = "stopped"
        current = try await document(fields)
        #expect(work.changes.counts?.total == 1)
        #expect(work.statusTotals(for: pull, in: current, isViewOnly: false) == .unknown)
    }

    @Test func theListAndItsFiles() async throws {
        let computer = Computer(["git.diff": Self.list, "git.status": ["untracked": ["notes.txt"]], "git.diff App/Row.swift": Self.hunks,
                                 "git.diff logo.png": ["hunks": []], "file.read logo.png": ["kind": "image", "dataUrl": "data:image/png;base64,AQID"],
                                 "file.read notes.txt": ["kind": "text", "content": "hello\n"]])
        let work = work(computer, try await document())
        await work.load()
        let files = try #require(work.list.value?.files)
        #expect(files.map(\.path) == ["App/Row.swift", "logo.png", "notes.txt"])
        #expect(computer.asked[0].params == ["workspaceId": "w", "mode": "worktree-vs-base", "base": "develop", "summaryLimit": 0])
        for file in files { await work.load(file) }
        #expect(work.page(files[0])?.value == .lines([.init(lines: [.init(.removed, 3, "a"), .init(.added, 3, "b")], old: 3, new: 3)]))
        #expect(work.page(files[1])?.value == .image(Data([1, 2, 3])))
        #expect(work.page(files[2])?.value == .lines([.init(lines: [.init(.added, 1, "hello")])]))
        #expect(computer.asked[2].params["filePath"] == "App/Row.swift" && computer.asked[2].params["summaryLimit"] == 1)

        // A page that is there isn't read twice, until the list is a newer one.
        let count = computer.asked.count
        await work.load(files[0])
        await work.load()
        #expect(computer.asked.count == count)
        await work.load(again: true)
        #expect(work.round == 2 && work.page(files[0])?.value != nil)
        await work.load(files[0])
        #expect(computer.asked.count == count + 3)
        // A screen that comes up right after it doesn't ask again.
        await work.refresh()
        #expect(computer.asked.count == count + 3)
    }

    @Test func aFileThatWasRenamedNamesBothPaths() async throws {
        let computer = Computer(["git.diff": ["hunks": [], "files": [["path": "b.swift", "oldPath": "a.swift", "status": "renamed", "additions": 0, "deletions": 0]]],
                                 "git.status": [:], "git.diff b.swift": ["hunks": []]])
        let work = work(computer, try await document())
        await work.load()
        let file = try #require(work.list.value?.files.first)
        await work.load(file)
        #expect(computer.asked.last?.params["oldFilePath"] == "a.swift")
        #expect(work.page(file)?.value == .noLines)
    }

    @Test func anAutoMergeConflictOutranksAnEarlierRepositoryWithFailedChecks() async throws {
        let row = try await document(["repositories": [
            ["repository": "example/app", "checkoutPath": "/workspace/app", "branch": "topic", "baseBranch": "main"],
            ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "topic", "baseBranch": "main"],
        ]])
        let failed: CloudJSONValue = ["number": 7, "state": "ready", "headSha": "aaa", "baseSha": "bbb", "mergeableState": "blocked"]
        let conflict: CloudJSONValue = ["number": 8, "state": "ready", "headSha": "ccc", "baseSha": "ddd", "mergeableState": "dirty",
                                         "autoMerge": ["method": "squash", "enabledAt": 1], "isMergeable": false]
        let checks: CloudJSONValue = ["checks": [["name": "Tests", "status": "completed", "conclusion": "failure", "required": true]],
                                      "total": 1, "failed": 1]
        let server = GithubScript(["gh.prSync": [failed, conflict], "gh.prGet": [failed, failed, conflict, conflict], "gh.prChecks": [checks]])
        let work = WorkspaceWork(workspace: place, transport: server, now: { Date() }, saved: nil, saves: SerialSaves(),
                                 document: { row }, mayReadGit: { true }, ask: { _, _ in throw ShellError.missingFixture })
        for pull in work.pulls { await pull.read() }
        #expect(work.pulls.map(\.stage) == [.failed(1), .conflicts])
        #expect(work.pull?.repository == "example/api" && work.pull?.number == 8)
        #expect(work.orderedPulls.map(\.number) == [8, 7])
    }

    @Test func aConflictedDraftComesBeforeFailedChecksUntilItIsClean() async throws {
        let row = try await document(["repositories": [
            ["repository": "example/app", "checkoutPath": "/workspace/app", "branch": "topic", "baseBranch": "main"],
            ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "topic", "baseBranch": "trunk"],
        ]])
        let failed: CloudJSONValue = ["number": 7, "state": "ready", "headSha": "aaa", "baseSha": "bbb", "mergeableState": "blocked"]
        let dirty: CloudJSONValue = ["number": 8, "state": "draft", "headSha": "ccc", "baseSha": "ddd", "canMerge": true,
                                     "mergeableState": "dirty", "isMergeable": false]
        let clean: CloudJSONValue = ["number": 8, "state": "draft", "headSha": "eee", "baseSha": "ddd", "canMerge": true,
                                     "mergeableState": "clean", "isMergeable": true]
        let checks: CloudJSONValue = ["checks": [["name": "Tests", "status": "completed", "conclusion": "failure", "required": true]]]
        let server = GithubScript(["gh.prSync": [failed, dirty], "gh.prGet": [failed, failed, dirty, dirty, clean, clean], "gh.prChecks": [checks]])
        let work = WorkspaceWork(workspace: place, transport: server, now: Date.init, saved: nil, saves: SerialSaves(),
                                 document: { row }, mayReadGit: { true }, ask: { _, _ in throw ShellError.missingFixture })
        for pull in work.pulls { await pull.read() }
        let draft = try #require(work.pulls.last)
        #expect(work.pulls.map(\.stage) == [.failed(1), .conflicts])
        #expect(work.pull === draft && work.orderedPulls.map(\.number) == [8, 7])
        let face = SessionPullRequestFace.of(try #require(draft.stage), number: draft.number, base: "trunk")
        #expect(face.step == .resolve && face.tone == .bad)
        #expect(face.offering { _ in false }.step == nil)
        await draft.read(again: true)
        #expect(draft.stage == .draft && draft.pull?.canMerge == true && !draft.missed)
        #expect(work.pull?.number == 7 && work.orderedPulls.map(\.number) == [7, 8])
    }

    @Test func closedRepositoriesComeBeforeReadyOnesAndKeepTheirOrder() async throws {
        let row = try await document(["repositories": [
            ["repository": "example/app", "checkoutPath": "/workspace/app", "branch": "topic", "baseBranch": "main"],
            ["repository": "example/web", "checkoutPath": "/workspace/web", "branch": "topic", "baseBranch": "release"],
            ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "topic", "baseBranch": "trunk"],
        ]])
        let ready: CloudJSONValue = ["number": 2, "state": "ready", "headSha": "aaa", "baseSha": "bbb",
                                     "mergeableState": "clean", "canMerge": true, "allowedMergeMethods": ["squash"]]
        let server = GithubScript(["gh.prSync": [ready, ["number": 9, "state": "closed"], ["number": 3, "state": "closed"]],
                                   "gh.prGet": [ready], "gh.prChecks": [["checks": []]]])
        let work = WorkspaceWork(workspace: place, transport: server, now: Date.init, saved: nil, saves: SerialSaves(),
                                 document: { row }, mayReadGit: { true }, ask: { _, _ in throw ShellError.missingFixture })
        for pull in work.pulls { await pull.read() }
        #expect(work.pulls.map(\.stage) == [.ready(allowed: true), .closed, .closed])
        #expect(work.orderedPulls.map(\.number) == [9, 3, 2])
        #expect(work.pull?.repository == "example/web")
    }

    @Test func severalRepositories() async throws {
        func repository(_ name: String, _ base: String) -> CloudJSONValue {
            ["repository": .string("example/" + name), "checkoutPath": .string("/workspace/" + name), "branch": "zeros/new", "baseBranch": .string(base)]
        }
        let computer = Computer(["git.diff example/app": Self.list, "git.status example/app": [:],
                                 "git.diff example/api": ["hunks": [], "files": [["path": "a.ts", "status": "modified"]]], "git.status example/api": [:],
                                 "git.diff example/api a.ts": Self.hunks])
        let work = work(computer, try await document(["repositories": [repository("app", "main"), repository("api", "trunk")]]))
        await work.load()
        let files = try #require(work.list.value?.files)
        #expect(files.map(\.path) == ["api/a.ts", "app/App/Row.swift", "app/logo.png"])
        let api = PullRequestWork(workspace: place, repository: "example/api", transport: FixtureTransport(), now: Date.init) { nil }
        #expect(work.files(for: api)?.files.map(\.path) == ["api/a.ts"])
        await work.load(files[0])
        #expect(computer.asked.last?.params["base"] == "trunk" && computer.asked.last?.params["repository"] == "example/api")
        #expect(work.page(files[0])?.value != nil)
    }

    @Test(arguments: [false, true]) func theListAndFileUseEachReportedBase(_ several: Bool) async throws {
        let report: CloudJSONValue = ["repositoryId": "1", "branch": "topic", "baseBranch": "release"]
        var fields: [String: CloudJSONValue] = ["branch": "topic", "github": report]
        if several {
            fields["repositories"] = [
                ["repository": "example/zeros", "checkoutPath": "/workspace/zeros", "branch": "topic", "baseBranch": "develop", "github": report],
                ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "fix", "baseBranch": "main",
                 "github": ["repositoryId": "2", "branch": "fix", "baseBranch": "stable"]],
            ]
        }
        let computer = Computer([:])
        for name in several ? [" example/zeros", " example/api"] : [""] {
            computer.answers["git.diff" + name] = Self.list
            computer.answers["git.status" + name] = ["untracked": []]
            computer.answers["git.diff" + name + " App/Row.swift"] = Self.hunks
        }
        let changes = work(computer, try await document(fields))
        await changes.load()
        let files = try #require(changes.list.value?.files)
        for file in files where file.name == "Row.swift" { await changes.load(file) }
        let diffs = computer.asked.filter { $0.op == "git.diff" }
        #expect(diffs.count == (several ? 4 : 2))
        for diff in diffs {
            #expect(diff.params["base"] == (diff.params["repository"] == "example/api" ? "stable" : "release"))
        }
    }

    @Test func savingTheCountDoesNotHoldTheList() async throws {
        let row = try await document(["github": nil])
        let files = (0..<2_000).map { CloudJSONValue.object(["path": .string("file-\($0)"), "status": "modified"]) }
        let computer = Computer(["git.diff": ["hunks": [], "files": .array(files)], "git.status": ["untracked": []]])
        let disk = HeldCountSave()
        let copy = SavedCopy(journal: disk, owner: OrganizationKey(account: place.account, organizationID: place.organizationID))
        let work = ChangesWork(workspaceID: row.id, saved: copy, document: { row }, ask: computer.ask)
        let reading = Task { await work.load() }
        await disk.waitForSave()
        #expect(work.list.value?.files.count == 2_000)
        #expect(work.counts?.total == 2_000)
        await disk.release()
        await reading.value
    }

    @Test func aSleepingComputerIsNoFailureOfItsOwn() async throws {
        let computer = Computer(["git.diff": Self.list, "git.status": [:]])
        let work = work(computer, try await document())
        computer.asleep = true
        await work.load()
        #expect(work.asleep && work.list.value == nil)
        #expect(await work.checkout(nil) == AgentTask.Checkout())
        computer.asleep = false
        await work.load(again: true)
        #expect(!work.asleep && work.list.value?.files.count == 2)
        let file = try #require(work.list.value?.files.first)
        // No answer for its lines: the computer runs, so it isn't asleep.
        await work.load(file)
        #expect(!work.asleep && work.page(file)?.failed == true)
    }

    @Test func whatGitSaysForTheAgentsTask() async throws {
        let computer = Computer(["git.status": ["untracked": ["a", "b"], "conflicted": [], "upstream": "origin/x"], "git.changeCounts": ["uncommitted": 5]])
        let work = work(computer, try await document())
        #expect(await work.checkout(nil) == .init(uncommitted: 5, hasUpstream: true))
        computer.answers["git.changeCounts"] = nil
        #expect(await work.checkout(nil) == .init(uncommitted: 2, hasUpstream: true))
    }
}

private actor HeldCountSave: SavedReadJournal {
    private var saving: CheckedContinuation<Void, Never>?
    private var waiting: CheckedContinuation<Void, Never>?

    func waitForSave() async {
        if saving == nil { await withCheckedContinuation { waiting = $0 } }
    }

    func release() { saving?.resume() }

    func save(_ changes: [SavedReadChange], of account: ChatCacheKey.Account, at date: Date) async {
        await withCheckedContinuation { saving = $0; waiting?.resume() }
    }

    func savedRead(_ name: String, in scope: SavedReadScope, of account: ChatCacheKey.Account) -> SavedRead? { nil }
    func savedReads(_ name: String, inWorkspacesOf organizationID: String, of account: ChatCacheKey.Account) -> [String: SavedRead] { [:] }
}

private extension SessionSampleTransport {
    func report(_ fields: [String: CloudJSONValue]) { changes = fields }
}

/// An open session with a sample's data: what the line above the message field shows and does.
@MainActor struct SessionChangesModelTests {
    private func opened(_ name: String) async throws -> SessionModel { try await opened(#require(SessionSample.changes(name))) }

    private func opened(_ sample: SessionSample, cache: GRDBChatCache = .inMemory()) async throws -> SessionModel {
        let transport = SessionSampleTransport(sample, base: FixtureTransport())
        let organization = try await transport.identity(for: FixtureTransport.account).organizations[0]
        let owner = OrganizationKey(account: FixtureTransport.account, organizationID: organization.id)
        let scope = OrganizationStores(key: owner, generation: UUID(), transport: transport, cache: cache, isPersonal: false, now: { Date() })
        scope.organization = { organization }
        await scope.workspaces.load()
        let workspace = owner.workspace(SessionSampleTransport.workspaceID)
        await scope.workspaces.loadSessions(in: workspace)
        let store = try #require(scope.chats.store(for: ChatCacheKey(workspace: workspace, chatID: SessionSample.chatID)))
        await store.open()
        return SessionModel(store: store, scope: scope)
    }

    private func read(_ model: SessionModel) async {
        for pull in model.work.pulls { await pull.read() }
        await model.work.changes.load(again: true)
    }

    @Test(arguments: [
        ("changes", "Pull request open", 1598, nil), ("pull-pending", "3 checks pending", 1598, nil), ("pull-failed", "2 checks failed", 1598, .fix),
        ("pull-conflicts", "Merge conflicts", 1598, .resolve), ("pull-ready", "Ready to merge", 1598, .merge), ("pull-merged", "Merged", 1598, .archive),
        ("no-pull-request", "4 changed files", nil, .create), ("changes-list", "7 changed files", nil, .create),
    ] as [(String, String, Int?, SessionPullRequestFace.Step?)])
    func theSamplesSayWhatTheFramesDo(_ name: String, _ words: String, _ number: Int?, _ step: SessionPullRequestFace.Step?) async throws {
        let model = try await opened(name)
        await read(model)
        let face = try #require(model.pullRequestFace)
        #expect(face.words == words)
        #expect(face.number == number && face.step == step)
        #expect(!model.work.pulls[0].missed && model.work.changes.list.value != nil)
        #expect(SessionPullRequestPill.isShown(model))
    }

    @Test(arguments: [
        ("unstable", false, "1 optional check failed · 1 optional check cancelled", .merge),
        ("unstable", nil, "1 check failed · 1 check cancelled", .merge),
        ("clean", false, "1 optional check failed · 1 optional check cancelled", .merge),
        ("clean", nil, "2 checks failed", .fix),
        ("unstable", true, "2 checks failed", .fix),
        ("dirty", false, "Merge conflicts", .resolve),
    ] as [(String, Bool?, String, SessionPullRequestFace.Step)])
    func failuresBesideTheNextStep(_ verdict: String, _ required: Bool?, _ words: String, _ step: SessionPullRequestFace.Step) async throws {
        var sample = try #require(SessionSample.changes("pull-ready"))
        guard case .object(var pull) = sample.answers["gh.prGet"] else { Issue.record("Missing pull request"); return }
        pull["mergeableState"] = .string(verdict)
        pull["isMergeable"] = .bool(verdict != "dirty")
        sample.answers["gh.prGet"] = .object(pull)
        let checks = ["failure", "cancelled"].map { result in
            var check: [String: CloudJSONValue] = ["name": .string(result), "status": "completed", "conclusion": .string(result)]
            check["required"] = required.map(CloudJSONValue.bool)
            return CloudJSONValue.object(check)
        }
        sample.answers["gh.prChecks"] = ["checks": .array(checks), "total": 2, "failed": 2, "pending": 0]
        let model = try await opened(sample)
        await read(model)
        let face = try #require(model.pullRequestFace)
        #expect(face.step == step && face.tone == (step == .merge ? .good : .bad))
        #expect(face.words.contains(words))
        if step == .merge { #expect(face.words.hasPrefix("Ready to merge")) }
    }

    @Test(arguments: ["awake", "asleep", "empty", "zero", "partial", "uncounted", "unknown", "remoteSide", "missed", "otherRepository"])
    func statusUsesOneComparison(_ state: String) async throws {
        var sample = try #require(SessionSample.changes("pull-ready"))
        var file: [String: CloudJSONValue] = ["path": "List.swift", "status": "modified", "additions": 20, "deletions": 4]
        if state == "zero" { file["additions"] = 0; file["deletions"] = nil }
        if state == "partial" { file["additions"] = 1; file["deletions"] = nil }
        if ["uncounted", "unknown", "remoteSide"].contains(state) {
            file["additions"] = nil
            file["deletions"] = nil
        }
        if state == "otherRepository" {
            sample.workspace["github"] = ["repositoryId": "2", "baseBranch": "main", "prNumber": 1598, "prState": "ready"]
        }
        if state == "asleep" { sample.workspace["state"] = "stopped" }
        if state == "unknown" || state == "remoteSide" {
            var remote = try #require(sample.answers["gh.prGet"]?.objectValue)
            remote["changedFiles"] = nil
            remote["additions"] = nil
            if state == "unknown" { remote["deletions"] = nil }
            sample.answers["gh.prGet"] = .object(remote)
        }
        sample.answers["git.diff"] = ["hunks": [], "files": .array(state == "empty" ? [] : [.object(file)])]
        let model = try await opened(sample)
        if state == "asleep" {
            model.workspaces.ask = { _, _, _ in
                Issue.record("Status contacted a sleeping computer")
                throw WorkspaceRequestFailure.asleep
            }
        }
        await read(model)
        if state == "missed" {
            model.workspaces.ask = { _, _, _ in throw ShellError.missingFixture }
            await model.work.changes.load(again: true)
        }
        let expected: SessionChangeTotals = switch state {
        case "awake": .init(files: 1, added: 20, removed: 4)
        case "empty": .init(files: 0, added: 0, removed: 0)
        case "zero": .init(files: 1, added: 0, removed: nil)
        case "partial": .init(files: 1, added: 1, removed: nil)
        case "remoteSide": .init(files: nil, added: nil, removed: 105)
        case "unknown": .init(files: 1, added: nil, removed: nil)
        case "otherRepository": .unknown
        default: .init(files: 4, added: 149, removed: 105)
        }
        let pull = try #require(model.work.pull)
        #expect(model.statusTotals(for: pull) == expected)
        let pill = try #require(SessionPullRequestPill(model: model).status)
        #expect(pill.lines == expected.lines)
        if state == "partial" { #expect(pill.lines.spoken == "1 line added") }
        if state == "asleep" { #expect(model.isAsleep) }
    }

    @Test func aMissedRetryKeepsTheConfirmedFileCountWithoutAPull() async throws {
        let model = try await opened("no-pull-request")
        await read(model)
        let pull = try #require(model.work.pull)
        #expect(pull.none && model.changedFiles == 4)
        model.workspaces.ask = { _, _, _ in throw ShellError.missingFixture }
        await model.work.changes.load(again: true)
        #expect(model.work.changes.list.missed && model.changedFiles == 4)
        #expect(model.statusTotals(for: pull) == SessionChangeTotals(files: 4, added: nil, removed: nil))
        #expect(SessionPullRequestPill(model: model).status?.words == "4 files")
    }

    @Test func eachRepositoryUsesItsOwnCheckoutTotals() async throws {
        var sample = try #require(SessionSample.changes("pull-ready"))
        sample.workspace["repositories"] = [
            ["repository": "example/app", "checkoutPath": "/workspace/app", "branch": "topic", "baseBranch": "main"],
            ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "topic", "baseBranch": "main"],
        ]
        let model = try await opened(sample)
        model.workspaces.ask = { _, op, params in
            if op == "git.status" { return ["untracked": []] }
            let api = params["repository"] == "example/api"
            return ["hunks": [], "files": [["path": "List.swift", "status": "modified", "additions": api ? 3 : 20, "deletions": api ? 1 : 4]]]
        }
        await read(model)
        let app = SessionChangeTotals(files: 1, added: 20, removed: 4)
        let api = SessionChangeTotals(files: 1, added: 3, removed: 1)
        #expect(model.work.pulls.map { model.statusTotals(for: $0) } == [app, api])
        #expect(SessionPullRequestPill(model: model).status?.lines == app.lines)
        #expect(model.work.changes.pillLines == SessionPillLines(added: 23, removed: 5))
    }

    @Test(arguments: ["squash", "later", "uncommitted", "rewritten", "asleep", "unknown"])
    func onlyNewWorkOffersAnotherPullRequest(_ state: String) async throws {
        var sample = try #require(SessionSample.changes("pull-merged"))
        let head = String(repeating: "1", count: 40)
        let other = String(repeating: "2", count: 40)
        sample.answers["git.changeCounts"] = ["uncommitted": state == "uncommitted" || state == "asleep" ? 1 : 0]
        if state != "unknown" {
            let parent = state == "later" ? head : other
            let tip = state == "squash" || state == "uncommitted" ? head : String(repeating: "3", count: 40)
            sample.answers["git.log"] = ["commits": [["sha": .string(tip), "parents": [.string(parent)]]]]
        }
        if state == "asleep" { sample.workspace["state"] = "stopped" }
        sample.answers["git.status"] = ["untracked": []]
        sample.answers["git.diff"] = ["hunks": [], "files": [["path": "List.swift", "status": "modified", "additions": 20, "deletions": 4]]]
        let model = try await opened(sample)
        await read(model)
        let face = try #require(model.pullRequestFace)
        let pill = try #require(SessionPullRequestPill(model: model).status)
        let changes = state == "later" || state == "uncommitted"
        #expect(pill.lines == (changes ? SessionPillLines(added: 20, removed: 4) : .none))
        #expect(face.words == "Merged" && face.tone == .merged && face.number == 1598)
        #expect(face.step == (state == "later" || state == "uncommitted" ? .create : .archive))
    }

    @Test(arguments: ["fast forward", "merge target", "rebase", "behind"])
    func noNewRequestForTheTargetsOwnCommits(_ history: String) async throws {
        var sample = try #require(SessionSample.changes("pull-merged"))
        sample.workspace["github"] = ["repositoryId": "1", "branch": "topic", "baseBranch": "release", "prNumber": 1598, "prState": "merged"]
        let model = try await opened(sample)
        let head = String(repeating: "1", count: 40)
        var compared = false
        model.workspaces.ask = { _, op, params in
            switch op {
            case "git.log":
                if params["ref"] == "new" {
                    #expect(params["base"] == "origin/release")
                    if history == "behind" {
                        compared = true
                        return ["commits": []]
                    }
                }
                let parents: [CloudJSONValue] = history == "merge target" ? [.string(head), "other"] : [.string(head)]
                return ["commits": [["sha": "new", "parents": .array(parents)]]]
            case "git.changeCounts": return ["all": 4, "uncommitted": 0]
            case "git.status": return ["untracked": []]
            case "git.diff":
                // The general Changes list can still compare against the branch's creation point.
                if params["mode"] == "worktree-vs-base" { return ["hunks": [], "files": [["path": "old", "status": "modified"]]] }
                compared = true
                #expect(params["base"] == "origin/release" && params["mode"] == "refs" && params["head"] == "new")
                return ["hunks": []]
            default: throw ShellError.missingFixture
            }
        }
        await read(model)
        #expect(compared && model.pullRequestFace?.step == .archive)
    }

    @Test func anUndoneEditCannotSendATask() async throws {
        let model = try await opened("pull-merged")
        var dirty = true
        var counts = 0
        model.workspaces.ask = { _, op, _ in
            switch op {
            case "git.changeCounts":
                counts += 1
                return ["all": 1, "uncommitted": dirty ? 1 : 0]
            case "git.status": return ["untracked": dirty ? ["draft"] : []]
            case "git.log": return ["commits": [["sha": "1111111111111111111111111111111111111111", "parents": []]]]
            case "git.diff": return ["hunks": []]
            default: throw ShellError.missingFixture
            }
        }
        await read(model)
        let pull = try #require(model.work.pull)
        #expect(model.pullRequestFace?.step == .create)
        await pull.read()
        #expect(counts == 1)
        dirty = false
        model.takeNextStep()
        while pull.giving, model.store.sender.queue.delivered == nil { try await Task.sleep(for: .milliseconds(5)) }
        #expect(model.store.sender.queue.delivered == nil && model.store.sender.queue.entries.isEmpty)
        #expect(model.pullRequestFace?.step == .archive)
        #expect(counts == 2)
    }

    @Test(arguments: [true, false]) func partialChecksUseGitHubsVerdictAndKeepUnknownRequirements(_ visible: Bool) async throws {
        var sample = try #require(SessionSample.changes("pull-ready"))
        guard case .object(var pull) = sample.answers["gh.prGet"] else { Issue.record("Missing pull request"); return }
        pull["mergeableState"] = "unstable"
        sample.answers["gh.prGet"] = .object(pull)
        let rows: [CloudJSONValue] = visible ? [["name": "Tests", "status": "completed", "conclusion": "failure"]] : []
        sample.answers["gh.prChecks"] = ["checks": .array(rows), "failed": visible ? 1 : 0, "pending": 0, "total": visible ? 1 : 0,
                                          "partial": ["refused": ["statuses"], "unseen": []]]
        let model = try await opened(sample)
        await read(model)
        let face = try #require(model.pullRequestFace)
        #expect(face.step == .merge && face.tone == .good)
        #expect(face.words == (visible ? "Ready to merge · 1 check failed · some checks may be missing" : "Ready to merge · a check hasn't passed"))
    }

    @Test func blockedChecksNameTheMissingRequirements() async throws {
        var sample = try #require(SessionSample.changes("pull-ready"))
        guard case .object(var pull) = sample.answers["gh.prGet"] else { Issue.record("Missing pull request"); return }
        pull["mergeableState"] = "blocked"
        sample.answers["gh.prGet"] = .object(pull)
        sample.answers["gh.prChecks"] = ["checks": [], "partial": ["refused": ["actions"], "unseen": ["Build", "Tests", "Lint"]]]
        let model = try await opened(sample)
        await read(model)
        #expect(model.pullRequestFace?.words == "Blocked from merging · Build, Tests +1 not shown")
        #expect(model.pullRequestFace?.step == nil)
    }

    @Test func onlyTheRepositoryWithNewWorkGetsTheTask() async throws {
        var sample = try #require(SessionSample.changes("pull-merged"))
        sample.workspace["repositories"] = [
            ["repository": "example/app", "checkoutPath": "/workspace/app", "branch": "zeros/new", "baseBranch": "main"],
            ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "zeros/new", "baseBranch": "trunk"],
        ]
        let model = try await opened(sample)
        model.workspaces.ask = { _, op, params in
            let api = params["repository"] == "example/api"
            switch op {
            case "git.changeCounts": return ["uncommitted": api ? 1 : 0]
            case "git.log": return ["commits": [["sha": "1111111111111111111111111111111111111111", "parents": []]]]
            case "git.diff": return ["hunks": [], "summary": true, "files": [["path": "old", "status": "modified"]]]
            case "git.status": return ["untracked": api ? ["new"] : []]
            default: throw ShellError.missingFixture
            }
        }
        await read(model)
        #expect(model.pullRequestFace?.step == .create)
        model.takeNextStep()
        #expect(model.work.pulls.filter(\.giving).map(\.repository) == ["example/api"])
    }

    @Test func onlyTheRequestOfThisBranchOpensHere() async throws {
        let model = try await opened("changes")
        await read(model)
        let repository = try #require(model.row?.repository)
        #expect(model.hasPullRequest("1598", repository: repository))
        #expect(!model.hasPullRequest("1599", repository: repository))
        #expect(!model.hasPullRequest("1598", repository: "someone/else"))
        model.opening(ComposerPill(kind: .pullRequest, value: "1598"))?()
        #expect(model.sheet?.id == "pull-request")
    }

    @Test func theSelectionReturnsOnlyToTheSameDraftWithNothingOverIt() async throws {
        let model = try await opened("changes")
        model.composer.show(ComposerText("one two"), [])
        let range = NSRange(location: 1, length: 2)
        let open = try #require(model.opening(ComposerPill(kind: .file, value: "a.swift")))
        model.fieldFocused = true
        model.composer.selection = range
        open()
        #expect(!model.fieldFocused && model.sheet != nil)
        model.composer.selection = NSRange()
        model.sheet = nil
        model.closedPill()
        #expect(model.fieldFocused && model.composer.selection == range)
        open()
        model.showChanges()
        model.closedPill()
        #expect(!model.fieldFocused)
        model.sheet = nil
        model.closedPill()
        #expect(!model.fieldFocused)
        open()
        model.sheet = nil
        model.closedPill()
        #expect(!model.fieldFocused)
    }

    @Test func theSevenFilesAndTheirLines() async throws {
        let model = try await opened("changes-list")
        await read(model)
        let changes = try #require(model.work.changes.list.value)
        #expect(SessionChangeWords.total(changes) == "7 files, 184 lines added, 197 removed")
        #expect(changes.folders.map(\.path) == ["apps/ios/App/Design", "apps/ios/App", "apps/ios/Tests"])
        for file in changes.files {
            await model.work.changes.load(file)
            guard case .lines(let passages)? = model.work.changes.page(file)?.value else { Issue.record("\(file.path)"); continue }
            #expect(passages.reduce(0) { $0 + $1.additions } == file.additions && passages.reduce(0) { $0 + $1.deletions } == file.deletions)
        }
        guard case .lines(let lead)? = model.work.changes.page(changes.files[0])?.value else { Issue.record("No lines"); return }
        #expect(SessionDiffWords.title(lead[0]) == "Lines 24 to 40" && changes.files[0].name == "ActivityLead.swift")
        #expect(SessionDiffWords.spoken(lead[0].lines[2]) == "Line 26, removed, let waiting: Bool")
    }

    private func recordedFiles(_ model: SessionModel) async throws -> [TurnChange] {
        let source = try #require(SessionPageSource(model, model.chat))
        let page = await SessionPageMaker().make(source.snapshot, source.inputs)
        let files = try #require(page.changes.values.first?.files)
        #expect(files == model.page?.changes)
        return files
    }

    @Test func theStepsShowWhatTheirTurnChanged() async throws {
        let model = try await opened("changes")
        let files = try await recordedFiles(model)
        #expect(files.map(\.file).prefix(3) == ["ActivityLead.swift", "PuzzleGlyph.swift", "DesignGallery.swift"] && files.count == 4)
        #expect(files.reduce(0) { $0 + $1.added } == 149 && files.reduce(0) { $0 + $1.removed } == 105)
        #expect(SessionChangeWords.spoken(try #require(files.first).changed) == "ActivityLead.swift, changed, 6 lines added, 2 removed")
        // The file opens by the path the agent used.
        await read(model)
        let changes = try #require(model.work.changes.list.value)
        #expect(SessionFilePath(files[0].path, in: model.row).file(in: changes)?.name == "ActivityLead.swift")
    }

    @Test func theLastTurnCannotStandInForAFullCount() async throws {
        let model = try await opened("asleep-files")
        #expect(model.isAsleep)
        await read(model)
        #expect(model.work.changes.asleep && model.work.changes.list.value == nil)
        let recorded = try await recordedFiles(model)
        #expect(recorded.count == 4 && model.changedFiles == nil && model.pullRequestFace == nil)
        #expect(await model.wake())
        await model.work.changes.load(again: true)
        #expect(!model.isAsleep && model.work.changes.list.value?.files.count == 4)
    }

    @Test func sleepKeepsTheFullCountAcrossLaunchesUntilSignOut() async throws {
        let cache = GRDBChatCache.inMemory()
        var sample = try #require(SessionSample.changes("no-pull-request"))
        sample.messages = [.user("Change one file"), .tool("Edit", kind: "edit", input: ["file_path": "a"]), .agent("Done")]
        sample.answers["git.diff"] = ["hunks": [], "summary": true, "files": [["path": "a", "status": "modified"], ["path": "b", "status": "added"]]]
        sample.answers["git.status"] = ["untracked": ["c"]]
        let awake = try await opened(sample, cache: cache)
        await read(awake)
        let first = try await recordedFiles(awake)
        #expect(awake.changedFiles == 3 && first.count == 1)
        await awake.workspaces.savesSettled()
        awake.scope.invalidate()

        sample.workspace["state"] = "stopped"
        let asleep = try await opened(sample, cache: cache)
        asleep.workspaces.ask = { _, _, _ in
            Issue.record("Reading the count contacted a sleeping computer")
            throw WorkspaceRequestFailure.asleep
        }
        await read(asleep)
        let restored = try await recordedFiles(asleep)
        #expect(asleep.work.changes.list.value == nil && restored.count == 1)
        #expect(asleep.changedFiles == 3 && asleep.pullRequestFace?.words == "3 changed files")
        #expect(SessionPullRequestPill(model: asleep).status?.lines == SessionPillLines.none)
        let pull = try #require(asleep.work.pull)
        #expect(asleep.statusTotals(for: pull) == SessionChangeTotals(files: 3, added: nil, removed: nil))
        asleep.scope.invalidate()

        try await cache.purge(place.account)
        try await cache.activate(place.account)
        let again = try await opened(sample, cache: cache)
        await read(again)
        #expect(again.changedFiles == nil)
    }

    @Test(arguments: ["branch", "baseBranch", "repository", "other repository", "other base", "other branch", "same"])
    func theWholeComparisonMustMatch(_ changed: String) async throws {
        let cache = GRDBChatCache.inMemory()
        var sample = try #require(SessionSample.changes("no-pull-request"))
        func repositories(_ name: String, _ branch: String, _ base: String) -> CloudJSONValue {
            [["repository": "example/app", "checkoutPath": "/workspace/app", "branch": "work", "baseBranch": "main"],
             ["repository": .string(name), "checkoutPath": "/workspace/api", "branch": .string(branch), "baseBranch": .string(base)]]
        }
        sample.workspace["repositories"] = repositories("example/api", "next", "trunk")
        let awake = try await opened(sample, cache: cache)
        await read(awake)
        #expect(awake.changedFiles == 8)
        awake.workspaces.ask = { _, op, params in
            if params["repository"] == "example/api" { throw WorkspaceRequestFailure.noAnswer(mayHaveRun: false) }
            return op == "git.status" ? ["untracked": []] : ["hunks": []]
        }
        await awake.work.changes.load(again: true)
        #expect(awake.work.changes.list.missed)
        await awake.workspaces.savesSettled()
        awake.scope.invalidate()

        sample.workspace["state"] = "stopped"
        switch changed {
        case "other repository": sample.workspace["repositories"] = repositories("example/server", "next", "trunk")
        case "other branch": sample.workspace["repositories"] = repositories("example/api", "topic", "trunk")
        case "other base": sample.workspace["repositories"] = repositories("example/api", "next", "main")
        case "same": break
        default: sample.workspace[changed] = "different"
        }
        let asleep = try await opened(sample, cache: cache)
        await read(asleep)
        #expect(asleep.changedFiles == (changed == "same" ? 8 : nil))
    }

    @Test(arguments: [false, true]) func detachedCheckoutsHaveNoSavedCount(_ several: Bool) async throws {
        let cache = GRDBChatCache.inMemory()
        var sample = try #require(SessionSample.changes("no-pull-request"))
        func setBranch(_ branch: CloudJSONValue) {
            let report: CloudJSONValue = ["repositoryId": "2", "baseBranch": "main", "branch": branch,
                                          "headSha": branch == .null ? "2222" : "1111"]
            if several {
                sample.workspace["repositories"] = [
                    ["repository": "example/zeros", "checkoutPath": "/workspace/zeros", "branch": "topic", "baseBranch": "main"],
                    ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "work", "baseBranch": "main", "github": report],
                ]
            } else {
                sample.workspace["branch"] = "work"
                sample.workspace["github"] = report
            }
        }
        setBranch("work")
        let awake = try await opened(sample, cache: cache)
        await read(awake)
        #expect(awake.changedFiles == (several ? 8 : 4))
        await awake.workspaces.savesSettled()
        awake.scope.invalidate()
        sample.workspace["state"] = "stopped"
        setBranch(.null)
        let asleep = try await opened(sample, cache: cache)
        await read(asleep)
        #expect(asleep.changedFiles == nil)
    }

    @Test func aNewHomeReadReplacesTheOpenWorkspacesComparison() async throws {
        let sample = try #require(SessionSample.changes("no-pull-request"))
        let transport = SessionSampleTransport(sample, base: FixtureTransport())
        let owner = OrganizationKey(account: place.account, organizationID: place.organizationID)
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init)
        store.ask = { _, op, _ in op == "git.status" ? ["untracked": ["one"]] : ["hunks": []] }
        await store.load()
        await store.openWorkspace(place)
        let changes = store.work(place).changes
        await changes.load()
        #expect(changes.counts?.total == 1)
        await transport.report(["state": "stopped"])
        await store.refresh(place)
        #expect(changes.counts?.total == 1)
        await transport.report(["baseBranch": "release", "state": "stopped"])
        await store.load()
        await store.openWorkspace(place)
        #expect(store.documents.first?.baseBranch == "release")
        #expect(store.document(place)?.baseBranch == "release")
        #expect(changes.counts == nil)
        await transport.report(["baseBranch": "main", "state": "stopped"])
        await store.refresh(place)
        #expect(store.document(place)?.baseBranch == "main" && changes.counts?.total == 1)
    }

    @Test(arguments: [false, true]) func createUsesTheBranchAndBaseThatWereCounted(_ several: Bool) async throws {
        let cache = GRDBChatCache.inMemory()
        var sample = try #require(SessionSample.changes("no-pull-request"))
        let report: CloudJSONValue = ["repositoryId": "2", "branch": "topic", "baseBranch": "release", "headSha": "1111"]
        if several {
            sample.workspace["repositories"] = [
                ["repository": "example/zeros", "checkoutPath": "/workspace/zeros", "branch": "first", "baseBranch": "main"],
                ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "work", "baseBranch": "main", "github": report],
            ]
        } else {
            sample.workspace["branch"] = "work"
            sample.workspace["github"] = report
        }
        let awake = try await opened(sample, cache: cache)
        awake.workspaces.ask = { _, op, params in
            let changed = params["repository"] != "example/zeros"
            return op == "git.status" ? ["untracked": changed ? ["notes.md"] : []] : ["hunks": []]
        }
        await read(awake)
        await awake.workspaces.savesSettled()
        awake.scope.invalidate()

        sample.workspace["state"] = "stopped"
        let asleep = try await opened(sample, cache: cache)
        await read(asleep)
        try #require(asleep.changedFiles == 1 && asleep.pullRequestFace?.step == .create)
        let pull = try #require(asleep.work.pulls.last)
        asleep.takeNextStep()
        while pull.giving, asleep.store.sender.queue.delivered == nil { try await Task.sleep(for: .milliseconds(5)) }
        let body = String(decoding: try #require(asleep.store.sender.queue.delivered?.body), as: UTF8.self)
        #expect(body.contains("The current branch is topic."))
        #expect(body.contains("--base 'release' --head 'topic'"))
        #expect(body.contains("HEAD:'topic'"))
    }

    @Test(arguments: ["home", "detail", "hint"]) func offlineRelaunchKeepsTheNewerComparison(_ last: String) async throws {
        let cache = GRDBChatCache.inMemory()
        let sample = try #require(SessionSample.changes("no-pull-request"))
        let transport = SessionSampleTransport(sample, base: FixtureTransport())
        let owner = OrganizationKey(account: place.account, organizationID: place.organizationID)
        let store = WorkspaceStore(owner: owner, transport: transport, now: Date.init, saved: cache)
        store.ask = { _, op, _ in op == "git.status" ? ["untracked": ["a", "b", "c"]] : ["hunks": []] }
        await store.load()
        let changes = store.work(place).changes
        await changes.load()
        try #require(changes.counts?.total == 3)
        await transport.report(["state": "stopped", "baseBranch": "main"])
        if last == "detail" { await store.load() } else { await store.openWorkspace(place) }
        await store.savesSettled()
        await transport.report(["state": "stopped", "baseBranch": "release"])
        switch last {
        case "hint":
            store.gathering = .zero
            store.hinted(WorkspaceHint(organizationID: owner.organizationID, workspaceID: place.workspaceID))
            await store.hintsRead()
        case "detail": await store.openWorkspace(place)
        default: await store.load()
        }
        try #require(store.document(place)?.baseBranch == "release" && changes.counts == nil)
        await store.savesSettled()
        store.invalidate()

        let offline = SwitchTransport()
        await offline.set(.unreachable)
        let next = WorkspaceStore(owner: owner, transport: offline, now: Date.init, saved: cache)
        await next.load()
        await next.openWorkspace(place)
        let restored = next.work(place).changes
        await restored.load()
        #expect(next.documents.first?.baseBranch == "release")
        #expect(next.document(place)?.baseBranch == "release")
        #expect(restored.counts == nil)
    }

    @Test(arguments: ["before", "during", "after"])
    func aFreeSeatCannotReadOrKeepWorkspaceChanges(_ moment: String) async throws {
        let model = try await opened("pull-merged")
        let organization = try #require(model.scope.organization())
        var fields = try #require(JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(organization)).objectValue)
        fields["seat"] = "free"
        let free: CloudOrganizationSummary = try value(.object(fields))
        let pull = try #require(model.work.pull)
        var calls = [String]()
        model.workspaces.ask = { _, op, _ in
            calls.append(op)
            if moment == "during" { model.scope.organization = { free } }
            switch op {
            case "git.changeCounts": return ["uncommitted": 1]
            case "git.log": return ["commits": [["sha": "1111111111111111111111111111111111111111", "parents": []]]]
            case "git.diff": return ["hunks": [], "files": [["path": "private", "status": "modified", "additions": 1]]]
            case "git.status": return ["untracked": []]
            default: throw ShellError.missingFixture
            }
        }
        if moment == "before" { model.scope.organization = { free } }
        await read(model)
        if moment == "after" {
            #expect(pull.newWork && model.changedFiles == 1)
            #expect(model.statusTotals(for: pull) == SessionChangeTotals(files: 1, added: 1, removed: nil))
            #expect(SessionPullRequestPill(model: model).status?.lines == SessionPillLines(added: 1, removed: nil))
            model.scope.organization = { free }
            calls.removeAll()
        }
        #expect(model.isViewOnly)
        await pull.read(again: true, details: true)
        await model.work.changes.load(again: true)
        #expect(pull.pull?.title != nil && !pull.missed)
        #expect(!pull.newWork && pull.submission == nil)
        #expect(model.statusTotals(for: pull) == .unknown)
        #expect(model.work.changes.pillLines == .none)
        #expect(SessionPullRequestPill(model: model).status?.lines == SessionPillLines.none)
        #expect(model.work.changes.counts == nil && model.work.changes.current == nil)
        #expect(calls.count == (moment == "during" ? 1 : 0))
    }

    @Test func nothingIsOfferedToThoseWhoCannotDoIt() async throws {
        var sample = try #require(SessionSample.changes("pull-ready"))
        sample.workspace["readOnly"] = true
        sample.workspace["canManage"] = false
        let reader = try await opened(sample)
        await read(reader)
        #expect(reader.pullRequestFace?.words == "Ready to merge" && reader.pullRequestFace?.step == nil)
        reader.takeNextStep()
        #expect(reader.work.question == nil)

        sample = try #require(SessionSample.changes("pull-merged"))
        sample.workspace["canManage"] = false
        let member = try await opened(sample)
        await read(member)
        #expect(member.pullRequestFace?.step == nil)
        // Someone who only reads can't see the files either, so the line isn't there without a pull request.
        sample = try #require(SessionSample.changes("no-pull-request"))
        sample.workspace["readOnly"] = true
        let other = try await opened(sample)
        for pull in other.work.pulls { await pull.read() }
        #expect(other.pullRequestFace == nil && !SessionPullRequestPill.isShown(other))
    }

    @Test func mergingAndArchivingAskFirst() async throws {
        let ready = try await opened("pull-ready")
        await read(ready)
        ready.takeNextStep()
        #expect(ready.work.question == .merge(repository: nil, revision: ready.work.pull?.reviewRevision))
        let merged = try await opened("pull-merged")
        await read(merged)
        merged.takeNextStep()
        #expect(merged.work.question == .archive)
    }

    @Test func aTaskGoesOutOnce() async throws {
        let model = try await opened("no-pull-request")
        await read(model)
        let pull = try #require(model.work.pulls.first)
        model.takeNextStep()
        #expect(pull.giving)
        // The second tap of an impatient finger.
        model.takeNextStep()
        while pull.giving, model.store.sender.queue.delivered == nil { try await Task.sleep(for: .milliseconds(5)) }
        let sent = try #require(model.store.sender.queue.delivered)
        #expect(model.work.problem == nil && sent.text == "Create a PR" && model.store.sender.queue.entries.isEmpty)
        // The agent gets the whole task, with what git said of the checkout.
        let body = String(decoding: try #require(sent.body), as: UTF8.self)
        #expect(body.contains("There are 4 uncommitted changes.") && body.contains("There is no upstream branch yet.") && body.contains("gh pr create"))
        // Once the agent has it, the button is gone, and comes back with the end of the turn.
        model.store.sender.live = .working
        while pull.giving { try await Task.sleep(for: .milliseconds(5)) }
        #expect(model.pullRequestFace?.words == "4 changed files" && model.pullRequestFace?.step == nil)
        #expect(sent.sequence == "1" && model.store.sender.queue.delivered?.sequence == "1")
    }

    @Test func aMergeWaitsForTheAgentAndArchivingDoesNot() async throws {
        let ready = try await opened("pull-ready")
        await read(ready)
        ready.store.sender.live = .working
        #expect(ready.pullRequestFace?.step == nil && !SessionPullRequestPill.isShown(ready))
        let merged = try await opened("pull-merged")
        await read(merged)
        merged.store.sender.live = .working
        #expect(merged.pullRequestFace?.step == .archive)
        // Without a network nothing can be done.
        merged.scope.chats.connectivity(online: false)
        #expect(merged.pullRequestFace?.words == "Merged" && merged.pullRequestFace?.step == nil)
    }

    @Test func withSeveralRepositoriesTheTaskIsAboutTheOneThatChanged() async throws {
        var sample = try #require(SessionSample.changes("no-pull-request"))
        sample.workspace["repositories"] = [
            ["repository": "example/app", "checkoutPath": "/workspace/app", "branch": "zeros/new", "baseBranch": "main"],
            ["repository": "example/api", "checkoutPath": "/workspace/api", "branch": "zeros/new", "baseBranch": "main"],
        ]
        let model = try await opened(sample)
        await read(model)
        // The sample answers the same for both, so each has changes: the sheet asks which.
        #expect(model.work.pulls.map(\.repository) == ["example/app", "example/api"])
        #expect(model.work.pulls.allSatisfy(model.hasChanges))
        #expect(model.work.orderedPulls.map(\.repository) == ["example/app", "example/api"])
        #expect(model.work.pull === model.work.orderedPulls.first)
        model.takeNextStep()
        #expect(model.sheet?.id == "pull-request" && !model.work.pulls.contains(where: \.giving))
    }
}

/// Answers each request about a pull request with the next answer the test gave for it; the last one stays.
private actor GithubScript: ShellTransport {
    private var answers: [String: [CloudJSONValue]]
    private var refusals: [String: CloudRefusal] = [:]
    private(set) var calls: [CloudGithubCall] = []

    private var timesOut = false
    func timeOut() { timesOut = true }

    private var authority: CloudJSONValue
    func changeAuthority(_ value: CloudJSONValue) { authority = value }

    init(_ answers: [String: [CloudJSONValue]], authority: CloudJSONValue = ["repositoryId": "1", "repository": "example/api", "branch": "topic", "baseBranch": "main", "connectionGeneration": "2", "contextRevision": "3"]) {
        self.answers = answers
        self.authority = authority
    }

    var ops: [String] { calls.map(\.op.rawValue) }
    func count(_ op: String) -> Int { calls.count { $0.op.rawValue == op } }
    func refuse(_ op: String, _ refusal: CloudRefusal?) { refusals[op] = refusal }

    func github<Answer: Decodable & Sendable>(_ key: ChatCacheKey.Workspace, _ call: CloudGithubCall) async throws -> CloudGithubReply<Answer> {
        calls.append(call)
        if timesOut { throw URLError(.timedOut) }
        let op = call.op.rawValue
        if let refusal = refusals[op] { throw refusal }
        guard let next = answers[op]?.first else { throw ShellError.missingFixture }
        if answers[op]!.count > 1 { answers[op]!.removeFirst() }
        if next.objectValue?["changed"] == true { throw CloudRefusal(status: 409, code: "github_pr_changed") }
        return CloudGithubReply(authority: try value(authority), result: try value(next))
    }

    func range(_ key: ChatCacheKey, request: CloudHistoryRequest) throws -> CloudHistoryReply<TranscriptRange> { throw ShellError.missingFixture }
    func since(_ key: ChatCacheKey, revision: Int) throws -> CloudHistoryReply<CloudMessageDeltaResult> { throw ShellError.missingFixture }
    func detail(_ key: ChatCacheKey.Workspace) throws -> CloudWorkspaceResponse { throw ShellError.missingFixture }
    func repositories(_ owner: OrganizationKey) throws -> RepositoryListing { throw ShellError.missingFixture }
    func identity(for account: ChatCacheKey.Account) throws -> CloudMeResponse { throw ShellError.missingFixture }
    func workspaces(_ owner: OrganizationKey, query: CloudWorkspaceListQuery) throws -> CloudWorkspaceListResponse { throw ShellError.missingFixture }
    func sessions(_ workspace: ChatCacheKey.Workspace) throws -> CloudHistoryReply<CloudChatListResult> { throw ShellError.missingFixture }
    func prompts(_ key: ChatCacheKey, query: CloudPromptListQuery) throws -> CloudPromptListResponse { throw ShellError.missingFixture }
    func send(_ key: ChatCacheKey, body: Data) -> CloudSendOutcome { .refused("unexpected_send") }
    func stop(_ key: ChatCacheKey, _ stop: CloudPromptStopRequest) throws -> CloudPromptStopOutcome { throw ShellError.missingFixture }
    func agentOptions(_ key: ChatCacheKey.Workspace) throws -> CloudAgentOptions? { nil }
}
