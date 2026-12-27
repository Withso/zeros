import Foundation
import Observation
import ZerosCore

/// The pull request of one repository of a workspace, as GitHub last told it. The server asks GitHub, so all of it works
/// while the workspace sleeps.
@MainActor @Observable
final class PullRequestWork {
    let workspace: ChatCacheKey.Workspace
    /// Which repository, in a workspace with several; nil where there is one.
    let repository: String?
    private let transport: any ShellTransport
    private let now: () -> Date
    /// What the workspace's own document says about it, shown until GitHub was asked.
    @ObservationIgnored private let documented: () -> CloudGithubRepositoryState?

    @ObservationIgnored var changes: ChangesWork?
    private var workAfterMerge: ChangesWork.Branch?

    private(set) var pull: CloudPullRequest? {
        didSet {
            if pull?.number != oldValue?.number || pull?.headSha != oldValue?.headSha || pull?.baseSha != oldValue?.baseSha {
                checks = nil
                workAfterMerge = nil
            }
        }
    }
    private(set) var checks: CloudPullRequestChecks?
    /// GitHub was asked and there is none for this branch.
    private(set) var none = false
    /// The number the document still named then. Another one there is a newer pull request.
    @ObservationIgnored private var gone: Int?
    /// The last question to GitHub got no answer.
    private(set) var missed = false
    private(set) var loading = false
    private(set) var merging = false
    /// A button's task is on its way to the agent, so the button takes no second tap.
    var giving = false
    /// Why the last merge didn't happen, in words.
    var refusal: String?
    @ObservationIgnored private var flight: Task<Void, Never>?

    init(workspace: ChatCacheKey.Workspace, repository: String? = nil, transport: any ShellTransport, now: @escaping () -> Date,
         documented: @escaping () -> CloudGithubRepositoryState?) {
        self.workspace = workspace
        self.repository = repository
        self.transport = transport
        self.now = now
        self.documented = documented
    }

    /// What the document says, while GitHub didn't deny it.
    private var known: CloudGithubRepositoryState? {
        guard let known = documented(), let number = known.prNumber, !none || number != gone else { return nil }
        return known
    }

    /// Nil where there is no pull request, or none is known of.
    var stage: PullRequestStage? {
        if let pull { return .of(pull, checks: checks) }
        return known.flatMap { .of(state: $0.prState) ?? .open }
    }

    var number: Int? { pull?.number ?? known?.prNumber }
    var url: URL? { (pull?.url ?? known?.prUrl).flatMap(Self.web) }

    struct Record: Equatable {
        let number: Int?
        let state: String?
        let branch: ChangesWork.Branch?
    }

    var recorded: Record {
        let own = documented()
        return Record(number: own?.prNumber, state: own?.prState, branch: changes?.runningBranch(repository, for: workspace.account.accountID))
    }

    var newWork: Bool {
        guard stage == .merged, !missed, let workAfterMerge else { return false }
        return workAfterMerge == recorded.branch
    }

    private func checkForNewWork() async {
        guard let pull, pull.isMerged, let branch = recorded.branch,
              await changes?.hasWork(after: pull.headSha, in: repository) == true, self.pull == pull, recorded.branch == branch
        else { workAfterMerge = nil; return }
        workAfterMerge = branch
    }

    /// Only a page on the web is opened.
    nonisolated static func web(_ address: String) -> URL? { URL(string: address).flatMap { $0.scheme?.lowercased() == "https" ? $0 : nil } }

    /// Reads it again. A read on its way is waited for instead.
    func read() async {
        if let flight { return await flight.value }
        let task = Task { [self] in
            loading = true
            defer { (loading, flight) = (false, nil) }
            do {
                try await ask()
                await checkForNewWork()
                missed = false
            } catch is CancellationError {
            } catch { missed = true }
        }
        flight = task
        await task.value
    }

    private func ask() async throws {
        // The branch can have another pull request by now, so GitHub is asked for the branch's own unless one is open.
        if number == nil || stage?.isFinal == true {
            let reply: CloudGithubReply<CloudPullRequest?> = try await transport.github(workspace, .sync(repository: repository))
            guard let found = reply.result else {
                gone = documented()?.prNumber
                (pull, checks, none) = (nil, nil, true)
                return
            }
            none = false
            // This answer is shorter than a full read's, which stays while both name the same pull request.
            // Merged is for good: an answer from just before the merge doesn't take it back.
            let another = pull?.number != found.number
            if another || found.isMerged || pull?.isMerged != true && (found.isClosed || pull?.isClosed == true) { pull = found }
        }
        guard let number, stage?.isFinal != true else { return }
        let before = pull
        let full: CloudGithubReply<CloudPullRequest> = try await transport.github(workspace, .get(number, repository: repository))
        // Checks have no head of their own in the reply. Start them after the head read, so an earlier
        // answer can't be paired with a later push. The server verifies the revision again before replying.
        let runs: CloudGithubReply<CloudPullRequestChecks>? = try? await transport.github(workspace, .checks(number, repository: repository))
        guard pull == before else { return }
        pull = full.result
        if let runs { checks = runs.result }
    }

    /// How long to wait before the next read, while someone looks; nil once nothing changes any more.
    func pause(after round: Int) -> Duration? {
        switch stage {
        case .merged, .closed: nil
        // GitHub works out whether it can be merged only when asked, so the answer is ready a little later.
        case .checking where round < 3: .seconds([5, 10, 20][round])
        case nil: .seconds(300)
        default: .seconds(60)
        }
    }

    /// Reads it and keeps it up to date until the task ends.
    func follow() async {
        var round = 0
        while !Task.isCancelled {
            await read()
            guard let pause = pause(after: round) else { return }
            round = stage == .checking ? round + 1 : 0
            do { try await Task.sleep(for: pause) } catch { return }
        }
    }

    /// Merges it as it stands on GitHub now, never as it stood when the button was drawn.
    func merge() async -> Bool {
        guard !merging, let number else { return false }
        merging = true
        refusal = nil
        defer { merging = false }
        do {
            let fresh: CloudGithubReply<CloudPullRequest> = try await transport.github(workspace, .get(number, repository: repository))
            let before = pull
            pull = fresh.result
            guard fresh.result.headSha == before?.headSha || before?.headSha == nil else { throw CloudRefusal(status: 409, code: "github_pr_changed") }
            guard case .ready(allowed: true) = PullRequestStage.of(fresh.result, checks: checks), let method = fresh.result.mergeMethod,
                  let call = CloudGithubCall.merge(fresh.result, method: method, expected: fresh.authority, repository: repository)
            else { throw CloudRefusal(status: 409, code: "github_merge_blocked") }
            let _: CloudGithubReply<Merged> = try await transport.github(workspace, call)
            if let merged = fresh.result.asMerged(at: now()) { pull = merged }
            await read()
            return true
        } catch is CancellationError {
            return false
        } catch {
            refusal = Self.words(for: error)
            await read()
            return false
        }
    }

    private nonisolated struct Merged: Decodable, Sendable {}

    static func words(for error: any Error) -> String {
        guard let refusal = error as? CloudRefusal else { return String(localized: "Zeros didn’t answer. Look at the pull request before you try again.") }
        return switch refusal.code {
        case "github_pr_changed": String(localized: "The pull request has changed. Look at it again first.")
        case "github_action_in_progress": String(localized: "Another change to this pull request is under way. Try again in a moment.")
        case "github_connection_required": String(localized: "GitHub isn’t connected. Connect it in Zeros on your Mac.")
        case "workspace_read_only": String(localized: "You can only read in this workspace.")
        default:
            refusal.status == 403 || refusal.status == 404
                ? String(localized: "You can’t merge in this repository.")
                : refusal.status == 429 ? String(localized: "GitHub gets too many requests. Try again in a few minutes.")
                : String(localized: "GitHub doesn’t allow the merge right now.")
        }
    }
}

extension CloudPullRequest {
    /// This pull request once its merge went through, shown until GitHub is asked again.
    nonisolated func asMerged(at date: Date) -> CloudPullRequest? {
        guard var fields = try? JSONSerialization.jsonObject(with: JSONEncoder().encode(self)) as? [String: Any] else { return nil }
        fields["state"] = State.merged.rawValue
        fields["mergedAt"] = date.timeIntervalSince1970 * 1000
        return (try? JSONSerialization.data(withJSONObject: fields)).flatMap { try? JSONDecoder().decode(CloudPullRequest.self, from: $0) }
    }
}
