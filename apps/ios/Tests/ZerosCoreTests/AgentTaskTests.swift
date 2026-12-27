import Foundation
import Testing
@testable import ZerosCore

/// The tasks of the buttons, word for word as the Mac writes them: `agent-tasks.json` came from its own builder.
struct AgentTaskTests {
    private static let mac: [String: String] = {
        guard let url = Bundle.module.url(forResource: "agent-tasks", withExtension: "json", subdirectory: "Fixtures"),
              let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }()

    @Test(arguments: [
        ("asleep", .init()), ("dirty", .init(uncommitted: 18, hasUpstream: false)), ("one", .init(uncommitted: 1, hasUpstream: true)),
        ("conflicted", .init(uncommitted: 3, conflicted: 2, underway: "merge", hasUpstream: true)), ("clean", .init(uncommitted: 0, hasUpstream: true)),
    ] as [(String, AgentTask.Checkout)])
    func createPullRequest(_ name: String, _ checkout: AgentTask.Checkout) throws {
        let task = AgentTask.createPullRequest(branch: "zeros/it's-new", base: "main", repository: "zeros-build/example", checkout: checkout)
        #expect(task.text == (try #require(Self.mac[name])))
        #expect(task.bubble == "Create a PR" && task.autoAction == "create-pr")
    }

    @Test func fixSetup() throws {
        let log = "\u{1b}[32mok\u{1b}[0m\r\nnpm ERR! ```\r\n\r\n"
        #expect(AgentTask.fixSetup(command: "bash scripts/setup.sh", log: log).text == (try #require(Self.mac["setup"])))
        #expect(AgentTask.fixSetup(command: nil, log: "").text == (try #require(Self.mac["setupWithoutLog"])))
    }

    /// A workspace that goes on with somebody's branch publishes there, not under its own branch's name.
    @Test func theBranchItPushesTo() {
        let checkout = AgentTask.Checkout(uncommitted: 0, hasUpstream: true, push: .init(place: "origin", name: "fix/it's"))
        let create = AgentTask.createPullRequest(branch: "zeros/new", base: "main", repository: "example/zeros", checkout: checkout).text
        #expect(create.contains("The current branch is zeros/new."))
        #expect(create.contains(#"git push -u 'https://github.com/example/zeros.git' 'HEAD:refs/heads/fix/it'\''s'`"#))
        #expect(create.contains(#"--head 'fix/it'\''s'`"#))
        #expect(AgentTask.resolveConflicts(base: "main", checkout: checkout).text ==
            #"Merge the remote branch (main) into your branch and resolve conflicts. Then, commit and push your changes. This workspace publishes to origin/fix/it's: push with `git push 'origin' 'HEAD:refs/heads/fix/it'\''s'`."#)
        let fork = AgentTask.Checkout(fork: .init(place: "someone/zeros", name: "fix"))
        #expect(AgentTask.resolveConflicts(base: "main", checkout: fork).text ==
            "Merge the remote branch (main) into your branch and resolve conflicts. Then, commit your changes. Don't push: this pull request's branch fix is in someone/zeros, which Zeros can't push to, and pushing here would create a new branch in this repository instead.")
    }

    @Test func resolveWithTheRepositorysOwnWords() {
        let task = AgentTask.resolveConflicts(base: "main", folder: "api", instructions: "  Keep both.\n")
        #expect(task.text == """
            This is about the repository in `api/` only. Leave the other repositories as they are.

            Merge the remote branch (main) into your branch and resolve conflicts. Then, commit and push your changes

            This repository's instructions for this action:
            Keep both.
            """)
        #expect(task.bubble == "Resolve" && task.autoAction == "resolve")
        #expect(!AgentTask.resolveConflicts(base: "main", instructions: " \n").text.contains("instructions"))
    }

    @Test func fixChecks() throws {
        func check(_ name: String, _ details: String?) throws -> CloudPullRequestChecks.Check {
            try (["name": .string(name), "detailsUrl": details.map { .string($0) } ?? .null] as CloudJSONValue).decoded()
        }
        let job = try check("Tests", "https://github.com/example/zeros/actions/runs/12/job/34?pr=7"), other = try check("Deploy", nil)
        let one = AgentTask.fixChecks([job], pull: 7, branch: "zeros/new")
        #expect(one.text == "The CI check `Tests` is failing on PR #7 (branch `zeros/new`). Details: https://github.com/example/zeros/actions/runs/12/job/34?pr=7 Read the failed job’s log with `gh api repos/example/zeros/actions/jobs/34/logs`. This works while other jobs are still running. Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs.")
        #expect(one.bubble == "Fix the failing check")
        let two = AgentTask.fixChecks([job, other], pull: 7, branch: "zeros/new", instructions: "Run pnpm test.")
        #expect(two.text.contains("The CI check `Deploy` is failing on PR #7 (branch `zeros/new`). Open the failing check’s own log from its details page."))
        #expect(two.text.hasSuffix("so the checks re-run.\n\nThis repository's instructions for this action:\nRun pnpm test."))
        #expect(two.bubble == "Fix the failing checks")
        #expect(AgentTask.fixChecks([], pull: 7, branch: "b").text.contains("Run `gh pr checks 7` to find them"))
    }

    @Test func theCheckoutFromGitsAnswers() {
        let status: CloudJSONValue = [
            "staged": [["path": "a", "status": "modified"]], "unstaged": [["path": "a"], ["path": "b"]], "untracked": ["c"],
            "conflicted": [["path": "d"]], "conflictState": "rebase", "upstream": "origin/zeros/new", "ahead": 1,
        ]
        #expect(AgentTask.Checkout(status: status, counts: ["all": 9, "uncommitted": 3]) ==
            .init(uncommitted: 3, conflicted: 1, underway: "rebase", hasUpstream: true))
        // Without the counts, the paths are counted once each.
        #expect(AgentTask.Checkout(status: status, counts: nil).uncommitted == 4)
        #expect(AgentTask.Checkout(status: nil, counts: ["uncommitted": 3]) == .init())
        let forked: CloudJSONValue = ["upstream": nil, "conflictState": nil, "pushBranch": "fix", "pushRemote": "fork",
                                      "forkSource": ["repository": "someone/zeros", "branch": "fix"]]
        #expect(AgentTask.Checkout(status: forked, counts: nil) == .init(uncommitted: 0, hasUpstream: false, push: .init(place: "fork", name: "fix"),
                                                                      fork: .init(place: "someone/zeros", name: "fix")))
    }

    @Test func aRepositorysPrompts() throws {
        func prompts(_ json: String) throws -> RepositoryPrompts { try JSONDecoder().decode(RepositoryPrompts.self, from: Data(json.utf8)) }
        #expect(try prompts(#"{"prompts":{"create_pr":"A","fix_errors":"B","resolve_merge_conflicts":"C","other":1}}"#) ==
            RepositoryPrompts(createPullRequest: "A", fixErrors: "B", resolveConflicts: "C"))
        #expect(try prompts(#"{"prompts":{"create_pr":null}}"#) == RepositoryPrompts())
        #expect(try prompts("{}") == RepositoryPrompts())
    }
}
