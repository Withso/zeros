import Foundation
import Testing
@testable import ZerosCore

struct NewSessionStartTests {
    @Test func interruptedPullKeepsItsSourceAndBytes() throws {
        let bytes = Data("""
        {"baseBranch":"next","organizationId":"\(key.organizationID)","repository":"example/project","sourceBranch":"feat"}
        """.utf8)
        let request = try JSONDecoder().decode(CloudWorkspaceCreateRequest.self, from: bytes)
        var intent = CloudCreateIntent()
        _ = intent.key(for: request) { "original" }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        var saved = try JSONDecoder().decode(CloudCreateIntent.self, from: encoder.encode(intent))
        #expect(try encoder.encode(saved.request) == bytes)
        #expect(saved.key(for: request) { "different" } == "original")
        let plain = CloudWorkspaceCreateRequest(organizationId: key.organizationID, repository: key.repository, baseBranch: "next")
        #expect(saved.key(for: plain) { "fresh" } == "fresh")
    }

    @Test func malformedRestoredSourcesCannotContinue() throws {
        let project = "77777777-0000-4000-8000-000000000001"
        for body in [
            #""repository":"example/project","sourceBranch":"topic""#,
            #""repository":"example/project","sourceBranch":"topic","baseBranch":"topic""#,
            #""repositories":[{"repository":"example/project","baseBranch":"main"}],"sourceBranch":"topic""#
        ] {
            let bytes = Data("""
            {"organizationId":"\(key.organizationID)","projectId":"\(project)",\(body)}
            """.utf8)
            let request = try JSONDecoder().decode(CloudWorkspaceCreateRequest.self, from: bytes)
            #expect(!request.isValid)
        }
        let item = NewSessionStart(scope: key, selected: "main").merging(into: "release")
        let same = NewSessionStart.Scope(organizationID: key.organizationID, projectID: project,
                                         repository: key.repository, repositoryID: "10")
        let replaced = NewSessionStart.Scope(organizationID: key.organizationID, projectID: project,
                                             repository: key.repository, repositoryID: "11")
        let migrated = try #require(item.migrated(to: same))
        #expect(migrated.destination == "release" && migrated.migrated(to: replaced) == nil)
    }

    @Test func targetChangeMustNotReplayAsARead() {
        let call = WorkspaceCall.operation("git.changeTarget", ["newTarget": "develop", "rebase": false])
        #expect(!call.reads)
        #expect(WorkspaceCall.operation("workspace.get", [:]).reads)
    }

    private let key = NewSessionStart.Scope(organizationID: "22222222-2222-4222-8222-222222222222",
                                            projectID: nil, repository: "example/project")
    private let data = Data(#"""
    {"pullRequests":[
      {"number":11,"isDraft":true,"title":"Another","headRepository":"example/project","headBranch":"x","baseBranch":"main"},
      {"number":12,"isDraft":false,"title":"Fork","headRepository":"other/project","headBranch":"fork","baseBranch":"main"},
      {"number":13,"isDraft":false,"title":"Update","headRepository":"Example/Project","headBranch":"feat","baseBranch":"next"},
      {"number":14,"isDraft":false,"title":"Gone","headRepository":null,"headBranch":"gone","baseBranch":"main"},
      {"number":15,"isDraft":false,"title":"Missing","headRepository":"example/project","headBranch":"bad"},
      {"number":16,"isDraft":false,"title":"Closed","headRepository":"example/project","state":"closed","headBranch":"old","baseBranch":"main"}
    ]}
    """#.utf8)

    @Test func onlyConfirmedPullHeadsCanContinue() throws {
        let list = try RepositoryPullRequests.starts(data, in: key)
        #expect(list.hasForks)
        #expect(list.matches("").map(\.number) == [13, 11])
        #expect(list.matches("#1").count == 2)
        #expect(list.matches("anoth").first?.draft == true)
        #expect(list.matches("feat").first?.number == 13)
        #expect(list.matches("fork").isEmpty)
        let pull = try #require(list.matches("13").first)
        let start = NewSessionStart(scope: key, selected: nil).choosing(pull)
        #expect(start.suffix(defaultBranch: "main") == "#13")
        #expect(start.target(defaultBranch: "main") == "next")
        let plan = try #require(start.plan(in: key, allowPullRequests: true, pulls: list))
        #expect(plan.sourceBranch == "feat" && plan.baseBranch == "next" && plan.pendingTarget == nil)
        let changed = start.merging(into: "release")
        #expect(changed.plan(in: key, allowPullRequests: true, pulls: list)?.baseBranch == "release")
        #expect(start.merging(into: "feat").plan(in: key, allowPullRequests: true, pulls: list) == nil)
        #expect(start.plan(in: key, allowPullRequests: false, pulls: list) == nil)
        #expect(start.plan(in: key, allowPullRequests: true, pulls: nil) == nil)
        let empty = try RepositoryPullRequests.starts(Data(#"{"pullRequests":[]}"#.utf8), in: key)
        #expect(start.plan(in: key, allowPullRequests: true, pulls: empty) == nil)
        let moved = Data(String(decoding: data, as: UTF8.self).replacingOccurrences(of: "feat", with: "moved").utf8)
        let updated = try RepositoryPullRequests.starts(moved, in: key)
        #expect(start.plan(in: key, allowPullRequests: true, pulls: updated) == nil)
        let encoded = try JSONEncoder().encode(changed)
        #expect(!String(decoding: encoded, as: UTF8.self).contains("Update"))
        #expect(try JSONDecoder().decode(NewSessionStart.self, from: encoded) == changed)
        let other = NewSessionStart.Scope(organizationID: key.organizationID, projectID: "other", repository: key.repository)
        #expect(start.plan(in: other, allowPullRequests: true, pulls: list) == nil)
        #expect(try start.plan(in: key, allowPullRequests: true, pulls: RepositoryPullRequests.starts(data, in: other)) == nil)
        let plain = changed.choosing("feat")
        #expect(plain.suffix(defaultBranch: "feat") == nil)
        let fresh = try #require(plain.plan(in: key, allowPullRequests: false, pulls: nil))
        #expect(fresh.sourceBranch == nil && fresh.baseBranch == "feat" && fresh.pendingTarget == "release")
    }

    @Test func onlyCompleteOpenListsCanConfirmAbsence() throws {
        let input = try JSONSerialization.jsonObject(with: data) as? [String: [[String: Any]]]
        let row = try #require(input?["pullRequests"]?.first)
        func page(_ count: Int) throws -> NewSessionStart.Pulls {
            let rows = (0..<count).map { offset in
                var item = row
                item["number"] = 300 + offset
                return item
            }
            return try RepositoryPullRequests.starts(JSONSerialization.data(withJSONObject: ["pullRequests": rows]), in: key)
        }
        #expect(try page(0).confirmsAbsence(of: 214))
        #expect(try page(49).confirmsAbsence(of: 214))
        #expect(try !page(49).confirmsAbsence(of: 300))
        #expect(try !page(50).confirmsAbsence(of: 214))
        #expect(try !RepositoryPullRequests.starts(data, in: key).confirmsAbsence(of: 214))
    }

    @Test func incompleteIsNotEmpty() {
        for reply in ["{}", #"{"pullRequests":null}"#, #"{"pullRequests":[{"number":2}]}"#] {
            #expect(throws: (any Error).self) { try RepositoryPullRequests.starts(Data(reply.utf8), in: key) }
        }
    }

    @Test func reportedDefaultLeadsWithoutInventingAPartialMatch() throws {
        let names = ["my-release", "main"] + (2..<100).map { "topic/\($0)" }
        let page = try NewSessionStart.Branches(names.map { .init(name: $0, isDefault: $0 == "main") })
        #expect(page.matches("", defaultBranch: nil).first == "main")
        #expect(page.matches("", defaultBranch: "topic/3").first == "topic/3")
        #expect(page.matches("release", defaultBranch: nil) == ["my-release"])
        #expect(page.matches("release/v3", defaultBranch: nil) == ["release/v3"])
    }

    @Test func firstPageNeverProvesAnUnlistedBranchIsGone() throws {
        let names = (0..<100).map { CloudSourceBranches.Branch(name: "topic/\($0)", isDefault: $0 == 1) }
        let page = try NewSessionStart.Branches(names)
        #expect(page.matches("", defaultBranch: "trunk").prefix(2) == ["trunk", "topic/0"])
        #expect(page.matches("Topic/99", defaultBranch: "trunk") == ["topic/99"])
        #expect(page.matches("feature/Actual", defaultBranch: "trunk") == ["feature/Actual"])
        #expect(page.matches("feature/Actual", defaultBranch: "trunk", allowTyped: false).isEmpty)
        #expect(page.matches("bad name", defaultBranch: "trunk").isEmpty)
        let short = try NewSessionStart.Branches(Array(names.dropLast()))
        #expect(short.matches("feature/Actual", defaultBranch: "trunk").isEmpty)
        #expect(short.matches("", defaultBranch: "topic/4").first == "topic/4")
        #expect(throws: (any Error).self) { try NewSessionStart.Branches(names + [names[0]]) }
        let start = NewSessionStart(scope: key, selected: "feature/Actual")
        #expect(start.target(defaultBranch: "main") == "feature/Actual")
        #expect(start.plan(in: key, allowPullRequests: true, pulls: nil)?.baseBranch == "feature/Actual")
        #expect(start.plan(in: key, allowPullRequests: true, pulls: nil)?.sourceBranch == nil)
        #expect(start.missing(status: 404, code: "github_repository_unavailable") == nil)
        #expect(start.missing(status: 403, code: "repository_branch_not_found") == nil)
        #expect(start.missing(status: 404, code: "repository_branch_not_found") == "feature/Actual")
        #expect(start.missing(status: 404, code: "repository_branch_not_found", repository: "example/docs",
                              branch: "feature/Actual") == nil)
        #expect(start.missing(status: 404, code: "repository_branch_not_found", repository: key.repository,
                              branch: "exact") == "exact")
    }

    @Test func unknownTargetNeedsAnOriginRefAndAnAmbiguousWriteOnlyReads() throws {
        let start = NewSessionStart(scope: key, selected: "release").merging(into: "topic")
        let workspace = ChatCacheKey.Workspace(account: .init(environment: "test", accountID: "account"),
                                               organizationID: key.organizationID, workspaceID: "workspace")
        let handoff = NewSessionStartTarget.Key(workspace: workspace, scope: key, receipt: "receipt", branch: "fresh")
        var target = try #require(NewSessionStartTarget(key: handoff, start: start, defaultBranch: nil))
        #expect(target.catalog(for: handoff) == .operation("git.repoBranchCatalog",
            ["workspaceId": "workspace", "repository": "example/project", "fetch": false]))
        func catalog(_ name: String, _ remote: String) -> CloudJSONValue {
            ["effectiveBase": "release", "remoteExists": true, "listedRemote": .string(remote),
             "branchSource": "remote", "branches": [["name": .string(name), "lastCommitDate": 100]]]
        }
        #expect(!target.verified(catalog("topic", "upstream"), for: handoff))
        #expect(!target.verified(catalog("other", "origin"), for: handoff))
        #expect(!target.verified([:], for: handoff))
        #expect(target.verified(catalog("topic", "origin"), for: handoff))
        let submitted = target.willSubmit(for: handoff)
        #expect(submitted)
        var replay = try JSONDecoder().decode(NewSessionStartTarget.self, from: JSONEncoder().encode(target))
        func row(_ base: String) -> CloudJSONValue {
            ["id": "workspace", "repoSlug": "example/project", "branch": "fresh", "baseBranch": .string(base)]
        }
        #expect(replay.next(for: handoff, ready: true, checkout: row("release")) == .blocked)
        #expect(replay.next(for: handoff, ready: true, checkout: row("topic")) == .complete)
    }

    @Test func targetSurvivesRestartAndCannotReplayOverANewerChoice() throws {
        let start = NewSessionStart(scope: key, selected: "release").merging(into: "main")
        let workspace = ChatCacheKey.Workspace(account: .init(environment: "test", accountID: "account"),
                                               organizationID: key.organizationID, workspaceID: "workspace")
        let handoff = NewSessionStartTarget.Key(workspace: workspace, scope: key, receipt: "receipt", branch: "fresh")
        let other = NewSessionStartTarget.Key(workspace: workspace, scope: key, receipt: "later", branch: "fresh")
        let params: [String: CloudJSONValue] = ["workspaceId": "workspace", "repository": "example/project"]
        var pending = try #require(NewSessionStartTarget(key: handoff, start: start, defaultBranch: "trunk"))
        #expect(pending.next(for: handoff, ready: false) == .blocked)
        #expect(pending.next(for: other, ready: true) == .blocked)
        #expect(pending.next(for: handoff, ready: true) == .read(.operation("workspace.get", params)))
        func row(_ name: String, repo: String = "example/project") -> CloudJSONValue {
            ["id": "workspace", "repoSlug": .string(repo), "branch": "fresh", "baseBranch": .string(name)]
        }
        #expect(pending.next(for: handoff, ready: true, checkout: row("release", repo: "example/other")) == .blocked)
        #expect(pending.next(for: handoff, ready: true, checkout: [:]) == .blocked)
        let change = WorkspaceCall.operation("git.changeTarget", [
            "workspaceId": "workspace", "repository": "example/project", "newTarget": "main", "rebase": false])
        #expect(pending.next(for: handoff, ready: true, checkout: row("release")) == .write(change))
        let partial = pending.confirm(["baseBranch": "main"], for: handoff)
        let foreign = pending.confirm(["baseBranch": "main", "conflicts": []], for: other)
        #expect(!partial && !foreign)
        let saved = try JSONEncoder().encode(pending)
        var again = try JSONDecoder().decode(NewSessionStartTarget.self, from: saved)
        var superseded = again
        #expect(superseded.next(for: handoff, ready: true, checkout: row("newer")) == .superseded)
        #expect(superseded.next(for: handoff, ready: true, checkout: row("release")) == .superseded)
        let stale = superseded.confirm(["baseBranch": "main", "conflicts": []], for: handoff)
        #expect(!stale)
        #expect(again.next(for: handoff, ready: true, checkout: row("main")) == .complete)
        let confirmed = pending.confirm(["baseBranch": "main", "conflicts": []], for: handoff)
        #expect(confirmed)
        var finished = try JSONDecoder().decode(NewSessionStartTarget.self, from: JSONEncoder().encode(pending))
        #expect(finished.next(for: handoff, ready: true) == .read(.operation("workspace.get", params)))
        #expect(finished.next(for: handoff, ready: true, checkout: row("release")) == .superseded)
        #expect(finished.next(for: handoff, ready: true, checkout: row("main")) == .complete)
        var corrected = try #require(superseded.corrected(to: "topic"))
        #expect(corrected.next(for: handoff, ready: true, checkout: row("changed-again")) == .superseded)
        #expect(superseded.next(for: handoff, ready: true, checkout: row("main")) == .complete)
    }
}
