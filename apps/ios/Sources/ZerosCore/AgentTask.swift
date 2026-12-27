import Foundation

/// A task a button gives the agent: the words it gets, and the short ones the chat shows for them. The words are the
/// Mac's, which its tests and the repository's own instructions build on.
public struct AgentTask: Equatable, Sendable {
    public let text: String
    /// What the message shows instead of the text; nil shows the text.
    public let bubble: String?
    public let autoAction: String?

    public init(text: String, bubble: String? = nil, autoAction: String? = nil) {
        self.text = text
        self.bubble = bubble
        self.autoAction = autoAction
    }
}

/// What a repository's settings add to the tasks of the pull request's buttons.
public struct RepositoryPrompts: Decodable, Equatable, Sendable {
    public let createPullRequest: String?
    public let fixErrors: String?
    public let resolveConflicts: String?

    public init(createPullRequest: String? = nil, fixErrors: String? = nil, resolveConflicts: String? = nil) {
        self.createPullRequest = createPullRequest
        self.fixErrors = fixErrors
        self.resolveConflicts = resolveConflicts
    }

    private enum Keys: String, CodingKey { case prompts }
    private enum Names: String, CodingKey { case create = "create_pr", fix = "fix_errors", resolve = "resolve_merge_conflicts" }

    public init(from decoder: Decoder) throws {
        let prompts = try? decoder.container(keyedBy: Keys.self).nestedContainer(keyedBy: Names.self, forKey: .prompts)
        createPullRequest = try? prompts?.decode(String.self, forKey: .create)
        fixErrors = try? prompts?.decode(String.self, forKey: .fix)
        resolveConflicts = try? prompts?.decode(String.self, forKey: .resolve)
    }
}

extension AgentTask {
    /// Which folder of a workspace with several repositories a task is about.
    private static func only(_ folder: String?) -> String {
        folder.map { "This is about the repository in `\($0)/` only. Leave the other repositories as they are.\n\n" } ?? ""
    }

    private static func with(_ brief: String, _ instructions: String?) -> String {
        guard let extra = instructions?.trimmingCharacters(in: .whitespacesAndNewlines), !extra.isEmpty else { return brief }
        return "\(brief)\n\nThis repository's instructions for this action:\n\(extra)"
    }

    /// Branches and repositories are data, not shell: quoted, with their apostrophes.
    private static func quoted(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: #"'\''"#) + "'" }

    /// What git says of the open checkout. Nil parts couldn't be read, as while the workspace sleeps.
    public struct Checkout: Equatable, Sendable {
        public var uncommitted: Int?
        public var conflicted: Int
        public var underway: String?
        public var hasUpstream: Bool?
        /// A workspace that goes on with somebody's branch pushes to that one, not to its own.
        public var push: Branch?
        /// The branch is in a fork, which Zeros can't push to.
        public var fork: Branch?

        public struct Branch: Equatable, Sendable {
            /// The remote, or the fork's repository.
            public let place: String
            public let name: String

            public init(place: String, name: String) {
                self.place = place
                self.name = name
            }
        }

        public init(uncommitted: Int? = nil, conflicted: Int = 0, underway: String? = nil, hasUpstream: Bool? = nil,
                    push: Branch? = nil, fork: Branch? = nil) {
            self.uncommitted = uncommitted
            self.conflicted = conflicted
            self.underway = underway
            self.hasUpstream = hasUpstream
            self.push = push
            self.fork = fork
        }

        private struct Status: Decodable {
            struct File: Decodable { let path: String }
            struct Fork: Decodable { let repository: String, branch: String }
            let staged: [File]?
            let unstaged: [File]?
            let untracked: [String]?
            let conflicted: [File]?
            let conflictState: String?
            let upstream: String?
            let pushBranch: String?
            let pushRemote: String?
            let forkSource: Fork?
        }

        private struct Counts: Decodable { let uncommitted: Int }

        /// The answers to `git.status` and `git.changeCounts`. Without the first nothing is known.
        public init(status: CloudJSONValue?, counts: CloudJSONValue?) {
            guard let status: Status = try? status?.decoded() else { self.init(); return }
            let conflicted = status.conflicted ?? []
            var paths = Set(status.untracked ?? [])
            for files in [status.staged ?? [], status.unstaged ?? [], conflicted] { paths.formUnion(files.map(\.path)) }
            let counted: Counts? = try? counts?.decoded()
            self.init(uncommitted: counted?.uncommitted ?? paths.count, conflicted: conflicted.count, underway: status.conflictState,
                      hasUpstream: status.upstream?.isEmpty == false,
                      push: status.pushBranch.map { Branch(place: status.pushRemote ?? "origin", name: $0) },
                      fork: status.forkSource.map { Branch(place: $0.repository, name: $0.branch) })
        }
    }

    public static func createPullRequest(branch: String, base: String, repository: String, checkout: Checkout = Checkout(),
                                         folder: String? = nil, instructions: String? = nil) -> Self {
        let count = switch checkout.uncommitted {
        case nil: "The uncommitted change count could not be read."
        case .some(...0): "There are no uncommitted changes."
        case 1: "There is 1 uncommitted change."
        case let count?: "There are \(count) uncommitted changes."
        }
        let upstream = switch checkout.hasUpstream {
        case nil: "The upstream branch could not be determined."
        case true?: "The branch already has an upstream."
        case false?: "There is no upstream branch yet."
        }
        var blockers: [String] = []
        if checkout.uncommitted == nil {
            blockers.append("Git status could not be read. Inspect the worktree for unresolved conflicts or an in-progress merge, rebase, cherry-pick, or revert before committing.")
        }
        if checkout.conflicted > 0 {
            let files = checkout.conflicted == 1 ? "1 file has" : "\(checkout.conflicted) files have"
            blockers.append("\(files) unresolved merge conflicts. Resolve them first — never commit conflict markers.")
        }
        if let underway = checkout.underway {
            blockers.append("A \(underway) is in progress in this worktree. Finish or abort it before committing.")
        }
        let scope = "Code and Design changes for this PR together. Inspect the index and stage only the intended paths. Preserve unrelated staged and unstaged changes, and leave `.context/` out unless the user asked to include it. Follow any instructions the user gave you about writing commit messages."
        let commit = switch checkout.uncommitted {
        case nil: "- If the inspection finds uncommitted changes, commit them: \(scope)"
        case 0?: "- The worktree was reported clean. Do not create an empty commit."
        default: "- Commit them: \(scope)"
        }
        let create = "gh pr create --repo \(quoted(repository)) --base \(quoted(base)) --head \(quoted(checkout.push?.name ?? branch))"
        let head = checkout.push.map { quoted("HEAD:refs/heads/\($0.name)") } ?? "HEAD:\(quoted(branch))"
        let brief = ["The user likes the current state of the code.", "", count, "The current branch is \(branch).",
                     "The target branch is \(repository)/\(base).",
                     "The pull request repository is \(repository). Keep existing remote and push URL configuration unchanged.", "",
                     upstream, "The user requested a PR.", ""]
            + (blockers.isEmpty ? [] : blockers + [""])
            + ["Follow these steps to create a PR:", "",
               "- If you have any skills related to creating PRs, invoke them now. Instructions there should take precedence over these instructions.",
               "- Inspect `git status` and run `git diff` to review uncommitted changes.",
               commit,
               "- Push with `git push -u \(quoted("https://github.com/\(repository).git")) \(head)`.",
               "- Review the full PR diff (target branch to HEAD, after committing) before writing the description.",
               "- Before creating anything, check whether this branch already has an open PR. If it does, report its URL and do not create a duplicate.",
               "- Use `\(create)` with non-interactive `--title` and `--body-file` arguments to create a PR onto the target branch. Keep the title under 80 characters. Keep the description under five sentences, unless the user instructed you otherwise. Describe not just changes made in this session but ALL committed changes in the branch diff.",
               "", "If any of these steps fail, ask the user for help."]
        return Self(text: only(folder) + with(brief.joined(separator: "\n"), instructions), bubble: "Create a PR", autoAction: "create-pr")
    }

    public static func resolveConflicts(base: String, checkout: Checkout = Checkout(), folder: String? = nil, instructions: String? = nil) -> Self {
        var brief = "Merge the remote branch (\(base)) into your branch and resolve conflicts. Then, commit"
        if let fork = checkout.fork {
            brief += " your changes. Don't push: this pull request's branch \(fork.name) is in \(fork.place), which Zeros can't push to, and pushing here would create a new branch in this repository instead."
        } else {
            brief += " and push your changes"
            if let push = checkout.push {
                brief += ". This workspace publishes to \(push.place)/\(push.name): push with `git push \(quoted(push.place)) \(quoted("HEAD:refs/heads/\(push.name)"))`."
            }
        }
        return Self(text: only(folder) + with(brief, instructions), bubble: "Resolve", autoAction: "resolve")
    }

    public static func fixChecks(_ checks: [CloudPullRequestChecks.Check], pull: Int, branch: String, folder: String? = nil,
                                 instructions: String? = nil) -> Self {
        let briefs = checks.map { check in
            let details = check.detailsUrl.map { " Details: \($0)" } ?? ""
            return "The CI check `\(check.name)` is failing on PR #\(pull) (branch `\(branch)`).\(details) \(log(check.detailsUrl, pull))"
        }
        let end = "Fix the root cause, verify the fix locally (build/tests), and commit and push so the \(checks.count == 1 ? "check re-runs" : "checks re-run")."
        let brief = checks.isEmpty
            ? "Checks are failing on PR #\(pull) (branch `\(branch)`). Run `gh pr checks \(pull)` to find them and read their logs. \(end)"
            : checks.count == 1 ? "\(briefs[0]) \(end)" : (briefs + [end]).joined(separator: "\n\n")
        return Self(text: only(folder) + with(brief, instructions), bubble: checks.count == 1 ? "Fix the failing check" : "Fix the failing checks")
    }

    private static func log(_ details: String?, _ pull: Int) -> String {
        if let details, let job = details.wholeMatch(of: #/https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/\d+\/job\/(\d+)(?:[?#].*)?/#) {
            return "Read the failed job’s log with `gh api repos/\(job.1)/\(job.2)/actions/jobs/\(job.3)/logs`. This works while other jobs are still running."
        }
        return "Open the failing check’s own log from its details page. Run `gh pr checks \(pull)` to find the check if needed."
    }

    /// The Mac's "Fix with agent" for a setup that failed. The server never runs a setup a second time.
    public static func fixSetup(command: String?, log: String) -> Self {
        let tail = SetupLog.tail(log)
        let lines = tail.isEmpty ? 0 : tail.split(separator: "\n", omittingEmptySubsequences: false).count
        let parts = ["This workspace's setup failed.",
                     command.map { "Setup command:\n\(fence($0))" },
                     tail.isEmpty ? "The setup log is no longer available; rerun the setup command to see the error."
                         : "Last \(lines) line\(lines == 1 ? "" : "s") of the setup log:\n\(fence(tail))",
                     "Find the cause and fix it, in the repository's files (such as the script the command runs) or the environment. Run the setup command again in this workspace to check it passes.",
                     "If the command itself has to change, tell me the new command to save as the repository's setup command in Zeros (the project's settings, under Setup). Don't edit Zeros settings files yourself."]
        return Self(text: parts.compactMap(\.self).joined(separator: "\n\n"), bubble: "Try the setup again")
    }

    private static func fence(_ text: String) -> String {
        let longest = text.matches(of: #/`+/#).map(\.output.count).max() ?? 0
        let ticks = String(repeating: "`", count: max(2, longest) + 1)
        return "\(ticks)\n\(text)\n\(ticks)"
    }
}

/// What a setup printed: a terminal's output, as plain text.
public enum SetupLog {
    public static let tailLines = 200
    /// Colours, and what moves the cursor or names the window.
    private static var escapes: some RegexComponent { #/\u{1B}(?:\[[0-?]*[ -\/]*[@-~]|\][^\u{07}\u{1B}]*(?:\u{07}|\u{1B}\\))/# }

    public static func plain(_ log: String) -> String {
        var text = log.replacing(escapes, with: "")
        text = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        return text
    }

    /// The lines as a terminal leaves them: a progress line that was written over and over shows only how it ended.
    public static func lines(_ log: String) -> [String] {
        let text = log.replacing(escapes, with: "").replacingOccurrences(of: "\r\n", with: "\n")
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false).map { line in
            String(line.split(separator: "\r").last ?? "")
        }
        while let last = lines.last, last.allSatisfy(\.isWhitespace) { lines.removeLast() }
        return lines
    }

    /// The last lines, without empty ones at the end.
    public static func tail(_ log: String, _ limit: Int = tailLines) -> String {
        var lines = plain(log).split(separator: "\n", omittingEmptySubsequences: false)
        while let last = lines.last, last.allSatisfy(\.isWhitespace) { lines.removeLast() }
        return lines.suffix(limit).joined(separator: "\n")
    }
}

/// How a workspace's setup is doing, as its live connection tells it.
public struct SetupInfo: Decodable, Equatable, Sendable {
    public enum State: String, Codable, Sendable { case running, passed, failed, stopped }
    public let hasCommand: Bool
    public let command: String?
    public let state: CloudResponseValue<State>?
    public let log: String?
    public let truncated: Bool?

    public init(answer: CloudJSONValue) throws { self = try answer.decoded() }
}
