import Foundation
import Testing
@testable import ZerosCore

/// Where a pull request stands, with the cases of the Mac's own test (`pr-status.test.ts`).
struct PullRequestStageTests {
    private func pull(_ merge: String?, state: String = "ready", _ more: [String: CloudJSONValue] = [:]) throws -> CloudPullRequest {
        var fields: [String: CloudJSONValue] = ["number": 7, "state": .string(state), "isMergeable": true]
        if let merge { fields["mergeableState"] = .string(merge) }
        return try CloudJSONValue.object(fields.merging(more) { $1 }).decoded()
    }

    private func run(_ name: String, _ status: String, _ conclusion: String? = nil, required: Bool? = nil) -> CloudJSONValue {
        ["name": .string(name), "status": .string(status), "conclusion": conclusion.map { .string($0) } ?? .null,
         "required": required.map { .bool($0) } ?? .null]
    }

    private func checks(_ runs: CloudJSONValue..., pending: Int64 = 0, failed: Int64 = 0, total: Int64? = nil,
                        expected: [CloudJSONValue] = []) throws -> CloudPullRequestChecks {
        try (["checks": .array(runs), "total": .integer(total ?? Int64(runs.count)), "failed": .integer(failed), "pending": .integer(pending),
              "expected": .array(expected)] as CloudJSONValue).decoded()
    }

    @Test func skippedChecksAreSeparateFromPassingChecks() throws {
        let result = try checks(run("Build", "completed", "skipped"), run("Tests", "completed", "success"))
        #expect(result.checks[0].outcome != result.checks[1].outcome)
        #expect(PullRequestStage.of(try pull("clean"), checks: result) == .ready(allowed: true))
    }

    @Test func mergedAndClosedWinOverEverything() throws {
        #expect(PullRequestStage.of(try pull("dirty", state: "merged"), checks: nil) == .merged)
        // GitHub's state can be a moment behind its own time of the merge.
        #expect(PullRequestStage.of(try pull("clean", ["mergedAt": 111]), checks: nil) == .merged)
        #expect(PullRequestStage.of(try pull("clean", state: "closed"), checks: nil) == .closed)
        #expect(PullRequestStage.merged.isFinal && PullRequestStage.closed.isFinal && !PullRequestStage.blocked.isFinal)
    }

    @Test func conflictsComeBeforeDraftButNotBeforeClosedOrMerged() throws {
        let failed = try checks(run("Tests", "completed", "failure", required: true), failed: 1)
        let draft = try pull("dirty", state: "draft", ["isMergeable": false])
        #expect(PullRequestStage.of(draft, checks: nil) == .conflicts)
        #expect(PullRequestStage.of(draft, checks: failed) == .conflicts)
        #expect(PullRequestStage.of(try pull("dirty", state: "closed"), checks: failed) == .closed)
        #expect(PullRequestStage.of(try pull("dirty", state: "merged"), checks: failed) == .merged)
        #expect(PullRequestStage.of(try pull("blocked", state: "draft"), checks: failed) == .draft)
    }

    @Test func aDraftIsADraftHoweverGitHubSaysIt() throws {
        #expect(PullRequestStage.of(try pull("blocked", state: "draft"), checks: nil) == .draft)
        #expect(PullRequestStage.of(try pull("draft"), checks: nil) == .draft)
        #expect(PullRequestStage.of(try pull(nil, state: "draft"), checks: nil) == .draft)
    }

    @Test func readyToMerge() throws {
        let four = try checks(total: 4)
        #expect(PullRequestStage.of(try pull("clean"), checks: four) == .ready(allowed: true))
        #expect(PullRequestStage.of(try pull("has_hooks"), checks: four) == .ready(allowed: true))
        #expect(PullRequestStage.of(try pull("unstable"), checks: nil) == .ready(allowed: true))
        for merge in ["clean", "unstable"] {
            let optional = try checks(run("build", "completed", "success", required: true), run("lint", "completed", "failure", required: false), failed: 1)
            #expect(PullRequestStage.of(try pull(merge), checks: optional) == .ready(allowed: true))
        }
        #expect(PullRequestStage.of(try pull("unstable"), checks: try checks(run("preview", "completed", "cancelled", required: false), failed: 1)) == .ready(allowed: true))
        #expect(PullRequestStage.of(try pull("unstable"), checks: try checks(run("lint", "completed", "failure"), failed: 1)) == .ready(allowed: true))
        #expect(PullRequestStage.of(try pull("unstable"), checks: try checks(run("preview", "in_progress", required: false), pending: 1)) == .ready(allowed: true))
    }

    @Test func readyWithoutTheRightToMerge() throws {
        #expect(PullRequestStage.of(try pull("clean", ["canMerge": false]), checks: nil) == .ready(allowed: false))
        #expect(PullRequestStage.of(try pull("clean", ["allowedMergeMethods": []]), checks: nil) == .ready(allowed: false))
        #expect(PullRequestStage.of(try pull("clean", ["allowedMergeMethods": ["rebase", "octopus"]]), checks: nil) == .ready(allowed: true))
    }

    @Test func aRequiredFailureHoldsTheMerge() throws {
        for merge in ["clean", "unstable"] {
            let failed = try checks(run("build", "completed", "failure", required: true), failed: 1)
            #expect(PullRequestStage.of(try pull(merge), checks: failed) == .failed(1))
        }
        // Also while others run, and where only the server's count tells of it.
        #expect(PullRequestStage.of(try pull("unstable"), checks: try checks(run("build", "completed", "failure", required: true), pending: 1, failed: 1, total: 3)) == .failed(1))
        #expect(PullRequestStage.of(try pull("clean"), checks: try checks(failed: 1, total: 3)) == .failed(1))
        #expect(PullRequestStage.of(try pull("unstable", ["isMergeable": nil]), checks: nil) == .notMergeable)
    }

    @Test func pendingChecks() throws {
        #expect(PullRequestStage.of(try pull("unknown"), checks: try checks(pending: 2, total: 5)) == .pending(2))
        let running = try checks(run("test", "in_progress", required: true), run("lint", "completed", "success", required: false), pending: 1)
        #expect(PullRequestStage.of(try pull("blocked"), checks: running) == .pending(1))
        // One that GitHub requires and that hasn't reported.
        #expect(PullRequestStage.of(try pull("clean"), checks: try checks(expected: [["name": "Review"]])) == .pending(1))
        #expect(PullRequestStage.of(try pull("blocked", ["reviewDecision": "review_required"]), checks: try checks(pending: 1, total: 1)) == .pending(1))
    }

    @Test func checksThatWaitForApprovalNeitherRunNorFail() throws {
        let build = run("build", "completed", "success", required: true)
        let environment = try checks(build, run("deploy", "waiting", required: true), pending: 1)
        let outside = try checks(build, run("deploy", "completed", "action_required", required: true), failed: 1)
        for waiting in [environment, outside] {
            #expect(PullRequestStage.of(try pull("blocked", ["isMergeable": nil]), checks: waiting) == .waitingForApproval(1))
        }
        let both = try checks(run("lint", "completed", "failure", required: true), run("deploy", "waiting", required: true), pending: 1, failed: 1)
        #expect(PullRequestStage.of(try pull("blocked", ["isMergeable": nil]), checks: both) == .failed(1))
        #expect(PullRequestStage.of(try pull("unstable"), checks: try checks(run("deploy", "waiting", required: true), pending: 1)) == .waitingForApproval(1))
    }

    @Test func theMergeQueueAndAutoMerge() throws {
        #expect(PullRequestStage.of(try pull("clean", ["mergeQueue": ["position": 3]]), checks: try checks(total: 2)) == .queued(position: 3))
        #expect(PullRequestStage.of(try pull("blocked", ["mergeQueue": ["position": nil]]), checks: try checks(failed: 1, total: 1)) == .queued(position: nil))
        #expect(PullRequestStage.of(try pull("clean", ["mergeQueue": nil]), checks: nil) == .ready(allowed: true))
        let running = try checks(run("test", "in_progress", required: true), pending: 1)
        #expect(PullRequestStage.of(try pull("blocked", ["autoMerge": ["method": "squash", "enabledAt": 1]]), checks: running) == .autoMerge)
        let failing = try checks(run("test", "completed", "failure", required: true), failed: 1)
        #expect(PullRequestStage.of(try pull("blocked", ["autoMerge": [:]]), checks: failing) == .failed(1))
    }

    @Test func conflictsTakePrecedenceOverAutoMergeAndItsFailures() throws {
        let conflict = try pull("dirty", ["isMergeable": false, "autoMerge": ["method": "squash", "enabledAt": 1]])
        let failing = try checks(run("test", "completed", "failure", required: true), failed: 1)
        #expect(PullRequestStage.of(conflict, checks: failing) == .conflicts)
        #expect(PullRequestStage.of(conflict, checks: nil) == .conflicts)
    }

    @Test func whatStandsInTheWayOtherwise() throws {
        #expect(PullRequestStage.of(try pull("behind"), checks: nil) == .behind)
        #expect(PullRequestStage.of(try pull("blocked"), checks: nil) == .blocked)
        #expect(PullRequestStage.of(try pull("blocked", ["reviewDecision": "approved"]), checks: nil) == .blocked)
        #expect(PullRequestStage.of(try pull("blocked", ["reviewDecision": "REVIEW_REQUIRED"]), checks: try checks(total: 1)) == .waitingForReview)
        #expect(PullRequestStage.of(try pull("unknown"), checks: nil) == .checking)
        #expect(PullRequestStage.of(try pull("dirty"), checks: nil) == .conflicts)
        // Not the Mac's order: nothing can pass before the conflicts are gone.
        #expect(PullRequestStage.of(try pull("dirty", ["isMergeable": false]), checks: try checks(run("test", "completed", "failure", required: true), failed: 1)) == .conflicts)
    }

    @Test func beforeGitHubWasAsked() throws {
        #expect(PullRequestStage.of(state: nil) == nil)
        #expect(PullRequestStage.of(state: "open") == .open)
        #expect(PullRequestStage.of(state: "ready") == .open)
        #expect(PullRequestStage.of(state: "DRAFT") == .draft)
        #expect(PullRequestStage.of(state: "merged") == .merged)
        #expect(PullRequestStage.of(state: "closed") == .closed)
        // A short answer without what only a full read knows.
        #expect(PullRequestStage.of(try pull(nil), checks: nil) == .open)
    }
}

struct PullRequestCheckTests {
    private typealias Check = CloudPullRequestChecks.Check

    private func check(_ fields: [String: CloudJSONValue]) throws -> CloudPullRequestChecks.Check {
        try CloudJSONValue.object(["name": "build"].merging(fields) { $1 }).decoded()
    }

    @Test(arguments: [
        ("success", "completed", Check.Outcome.passed), ("neutral", "completed", .passed), ("skipped", "completed", .skipped),
        ("SUCCESS", "COMPLETED", .passed), ("failure", "completed", .failed), ("cancelled", "completed", .failed), ("timed_out", "completed", .failed),
        ("startup_failure", "completed", .failed), ("stale", "completed", .failed), ("error", "completed", .failed),
        ("action_required", "completed", .waiting), (nil, "waiting", .waiting), (nil, "failure", .failed), (nil, "in_progress", .running),
        (nil, "queued", .queued), (nil, "pending", .queued), (nil, nil, .queued), ("something_new", "completed", .queued),
    ] as [(String?, String?, Check.Outcome)])
    private func outcomes(_ conclusion: String?, _ status: String?, _ outcome: Check.Outcome) throws {
        let check = try check(["conclusion": conclusion.map { .string($0) } ?? .null, "status": status.map { .string($0) } ?? .null])
        #expect(check.outcome == outcome)
    }

    @Test func durations() throws {
        let now = Date(timeIntervalSince1970: 1_000)
        #expect(try check(["status": "completed", "conclusion": "success", "startedAt": 100_000, "completedAt": 460_000]).duration(now: now) == 360)
        #expect(try check(["status": "in_progress", "startedAt": 760_000]).duration(now: now) == 240)
        #expect(try check(["status": "queued", "startedAt": 760_000]).duration(now: now) == nil)
        #expect(try check(["status": "completed", "conclusion": "success"]).duration(now: now) == nil)
        // Finished without a time, or with one before its start.
        #expect(try check(["status": "completed", "conclusion": "failure", "startedAt": 760_000]).duration(now: now) == nil)
        #expect(try check(["status": "completed", "conclusion": "success", "startedAt": 760_000, "completedAt": 700_000]).duration(now: now) == nil)
    }

    @Test func whatNeedsALookComesFirst() throws {
        let checks: CloudPullRequestChecks = try (["checks": [
            ["name": "a", "conclusion": "success"], ["name": "b", "status": "in_progress"], ["name": "c", "conclusion": "action_required"],
            ["name": "d", "status": "queued"], ["name": "e", "conclusion": "failure"], ["name": "f", "conclusion": "success"],
            ["name": "g", "conclusion": "failure"],
        ]] as CloudJSONValue).decoded()
        #expect(checks.ordered.map(\.name) == ["e", "g", "c", "a", "b", "d", "f"])
    }
}

/// The server takes no key it doesn't know and no null.
struct PullRequestCallTests {
    private func json(_ call: CloudGithubCall) throws -> CloudJSONValue {
        try JSONDecoder().decode(CloudJSONValue.self, from: JSONEncoder().encode(call))
    }

    @Test func markingReadyBindsBothCommitsAndTheRepository() throws {
        let draft: CloudPullRequest = try (["number": 7, "state": "draft", "headSha": "a", "baseSha": "b", "canMerge": true] as CloudJSONValue).decoded()
        let receipt: CloudJSONValue = ["repositoryId": "1", "repository": "example/api", "branch": "topic",
                                       "baseBranch": "main", "connectionGeneration": "2", "contextRevision": "3"]
        let authority: CloudGithubAuthority = try receipt.decoded()
        let call = try #require(CloudGithubCall.markReady(draft, expected: authority, repository: "example/api"))
        #expect(try json(call) == ["op": "gh.prMarkReady", "repository": "example/api", "expected": receipt,
                                   "params": ["prNumber": 7, "headSha": "a", "baseSha": "b"]])
        #expect(CloudGithubCall.markReady(draft, expected: authority, repository: "example/web") == nil)
        let dirty: CloudPullRequest = try (["number": 7, "state": "draft", "headSha": "a", "baseSha": "b", "canMerge": true,
                                           "mergeableState": "dirty", "isMergeable": false] as CloudJSONValue).decoded()
        #expect(CloudGithubCall.markReady(dirty, expected: authority) == nil)
        let partial: CloudGithubAuthority = try (["repositoryId": "1"] as CloudJSONValue).decoded()
        #expect(CloudGithubCall.markReady(draft, expected: partial) == nil)
    }

    @Test func readsNameOnlyWhatTheyNeed() throws {
        #expect(try json(.sync()) == ["op": "gh.prSync", "params": [:]])
        #expect(try json(.sync(repository: "example/api")) == ["op": "gh.prSync", "params": [:], "repository": "example/api"])
        #expect(try json(.get(7)) == ["op": "gh.prGet", "params": ["prNumber": 7]])
        #expect(try json(.checks(7, repository: "example/api")) == ["op": "gh.prChecks", "params": ["prNumber": 7], "repository": "example/api"])
    }

    @Test func mergeRequiresTheSelectedCheckoutAndCompleteAuthority() throws {
        let pull: CloudPullRequest = try (["number": 7, "state": "ready", "headSha": "a", "baseSha": "b", "baseBranch": "main"] as CloudJSONValue).decoded()
        let receipt: CloudJSONValue = ["repositoryId": "1", "repository": "example/api", "branch": "topic",
                                       "baseBranch": "main", "connectionGeneration": "2", "contextRevision": "3"]
        let authority: CloudGithubAuthority = try receipt.decoded()
        #expect(CloudGithubCall.merge(pull, method: .merge, expected: authority, repository: "example/web") == nil)
        let partial: CloudGithubAuthority = try (["repositoryId": "1"] as CloudJSONValue).decoded()
        #expect(CloudGithubCall.merge(pull, method: .merge, expected: partial) == nil)
    }

    @Test func aMergeSendsWhatWasReadBack() throws {
        let authority: CloudJSONValue = ["repositoryId": "1", "connection": ["id": "c", "revision": 4], "headSha": nil,
                                         "repository": "example/api", "branch": "topic", "baseBranch": "main",
                                         "connectionGeneration": "2", "contextRevision": "3"]
        let reply: CloudGithubReply<CloudPullRequest> = try (["authority": authority, "result": [
            "number": 7, "state": "ready", "headSha": "aaa", "baseSha": "bbb", "allowedMergeMethods": ["merge", "squash"],
        ]] as CloudJSONValue).decoded()
        let method = try #require(reply.result.mergeMethod)
        let call = try #require(CloudGithubCall.merge(reply.result, method: method, expected: reply.authority))
        #expect(try json(call) == ["op": "gh.prMerge", "params": ["prNumber": 7, "headSha": "aaa", "baseSha": "bbb", "method": "squash"],
                                   "expected": authority])
    }

    @Test func withoutBothCommitsThereIsNoMerge() throws {
        let pull: CloudPullRequest = try (["number": 7, "state": "ready", "headSha": "aaa"] as CloudJSONValue).decoded()
        let authority: CloudGithubAuthority = try ([:] as CloudJSONValue).decoded()
        #expect(CloudGithubCall.merge(pull, method: .squash, expected: authority) == nil)
    }

    @Test func theMacsOrderOfWaysToMerge() throws {
        func method(_ allowed: CloudJSONValue) throws -> CloudGithubCall.MergeMethod? {
            (try (["number": 7, "state": "ready", "allowedMergeMethods": allowed] as CloudJSONValue).decoded() as CloudPullRequest).mergeMethod
        }
        #expect(try method(["merge", "rebase", "squash"]) == .squash)
        #expect(try method(["merge", "rebase"]) == .rebase)
        #expect(try method(["merge"]) == .merge)
        #expect(try method([]) == nil)
        #expect(try method(nil) == .squash)
    }

    @Test func aBranchWithoutAPullRequest() throws {
        let none: CloudGithubReply<CloudPullRequest?> = try JSONDecoder().decode(CloudGithubReply<CloudPullRequest?>.self,
                                                                                 from: Data(#"{"authority":{"repositoryId":"1"},"result":null}"#.utf8))
        #expect(none.result == nil)
        let one = try JSONDecoder().decode(CloudGithubReply<CloudPullRequest?>.self, from: Data("""
            {"authority":{},"result":{"number":7,"url":"https://github.com/example/zeros/pull/7","state":"later","title":"T","extra":{"a":1},
            "mergedAt":null,"additions":3,"deletions":0,"changedFiles":1}}
            """.utf8))
        // A state of a newer server is still an open pull request.
        #expect(one.result?.number == 7 && one.result?.isMerged == false && one.result?.isClosed == false)
        #expect(try PullRequestStage.of(#require(one.result), checks: nil) == .open)
    }
}
