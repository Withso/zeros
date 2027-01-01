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
    private struct Evidence {
        let branch: ChangesWork.Branch
        let startedAt: ContinuousClock.Instant
        let at: Date
        let submission: ChangesWork.Submission?
    }
    private var workAfterMerge: Evidence?
    /// A push interrupted a read. Keep the number, never the old verdict or checks.
    private var changing: Int?

    private(set) var pull: CloudPullRequest? {
        didSet {
            if pull?.number != oldValue?.number || pull?.headSha != oldValue?.headSha ||
                pull?.baseSha != oldValue?.baseSha || pull?.baseBranch != oldValue?.baseBranch {
                checks = nil
                workAfterMerge = nil
            }
        }
    }
    private(set) var authority: CloudGithubAuthority? {
        didSet {
            if authority != oldValue {
                checks = nil
                workAfterMerge = nil
            }
        }
    }
    private(set) var checks: CloudPullRequestChecks?
    private(set) var checksCurrent = false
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
    @ObservationIgnored private var flightStarted: ContinuousClock.Instant?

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
        if changing != nil { return .checking }
        if let pull { return .of(pull, checks: checks) }
        return known.flatMap { .of(state: $0.prState) ?? .open }
    }

    var number: Int? { changing ?? pull?.number ?? known?.prNumber }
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
        return workAfterMerge.branch == recorded.branch && workAfterMerge.submission != nil
    }

    var submission: ChangesWork.Submission? { newWork ? workAfterMerge?.submission : nil }

    /// A sheet opened from the pill can reuse its Git read. A new turn, explicit refresh or send always asks again.
    private func checkForNewWork(again: Bool) async -> AgentTask.Checkout? {
        guard let pull, pull.isMerged, let branch = recorded.branch else { workAfterMerge = nil; return nil }
        if !again, let previous = workAfterMerge, previous.branch == branch, now().timeIntervalSince(previous.at) < 10 {
            return previous.submission?.checkout
        }
        let startedAt = ContinuousClock.now
        let submission = await changes?.submission(after: pull.headSha, in: repository, base: branch.base)
        guard self.pull == pull, recorded.branch == branch else { return nil }
        workAfterMerge = Evidence(branch: branch, startedAt: startedAt, at: now(), submission: submission)
        return submission?.checkout
    }

    func confirmNewWork() async -> AgentTask.Checkout? {
        if let flight { await flight.value }
        guard newWork else { return nil }
        return await checkForNewWork(again: true)
    }

    /// Only a page on the web is opened.
    nonisolated static func web(_ address: String) -> URL? { URL(string: address).flatMap { $0.scheme?.lowercased() == "https" ? $0 : nil } }

    /// Reads it again. A read on its way is waited for instead.
    func read(again: Bool = false, details: Bool = false) async {
        if let flight {
            await flight.value
            guard details, stage?.isFinal == true, checks == nil, self.flight == nil else { return }
        }
        let task = Task { [self] in
            loading = true
            defer { (loading, flight) = (false, nil) }
            do {
                try await ask(details: details)
                _ = await checkForNewWork(again: again)
                missed = false
            } catch is CancellationError {
            } catch { checksCurrent = false; missed = true }
        }
        flightStarted = .now
        flight = task
        await task.value
    }

    private func ask(details: Bool) async throws {
        // The branch can have another pull request by now, so GitHub is asked for the branch's own unless one is open.
        if number == nil || stage?.isFinal == true {
            let reply: CloudGithubReply<CloudPullRequest?> = try await transport.github(workspace, .sync(repository: repository))
            guard let found = reply.result else {
                authority = nil
                gone = documented()?.prNumber
                (pull, checks, none) = (nil, nil, true)
                return
            }
            none = false
            authority = reply.authority
            // This answer is shorter than a full read's, which stays while both name the same pull request.
            // Merged is for good: an answer from just before the merge doesn't take it back.
            let another = pull?.number != found.number
            if another || found.isMerged && pull?.isMerged != true || pull?.isMerged != true && found.isClosed != pull?.isClosed {
                pull = found
            }
        }
        guard let number, details || stage?.isFinal != true else { return }
        // Checks have no revision in their reply. The two reads around them must name the same commits.
        for attempt in 0...1 {
            var before = pull
            do {
                let first: CloudGithubReply<CloudPullRequest> = try await transport.github(workspace, .get(number, repository: repository))
                guard pull == before else { return }
                if let old = before, old.headSha != first.result.headSha || old.baseSha != first.result.baseSha || old.baseBranch != first.result.baseBranch {
                    changing = number
                    pull = nil
                    before = nil
                }
                let runs: CloudGithubReply<CloudPullRequestChecks>?
                do {
                    runs = try await transport.github(workspace, .checks(number, repository: repository))
                } catch let refusal as CloudRefusal where refusal.code == "github_pr_changed" {
                    throw refusal
                } catch {
                    runs = nil
                }
                let last: CloudGithubReply<CloudPullRequest> = try await transport.github(workspace, .get(number, repository: repository))
                guard pull == before else { return }
                guard first.result.number == number, last.result.number == number, first.authority == last.authority,
                      first.authorityCurrent, last.authorityCurrent, runs?.authorityCurrent != false,
                      first.result.baseBranch == last.result.baseBranch,
                      runs == nil || runs?.authority == last.authority,
                      first.result.headSha != nil, first.result.headSha == last.result.headSha,
                      first.result.baseSha == last.result.baseSha else { throw CloudRefusal(status: 409, code: "github_pr_changed") }
                guard before?.isMerged != true || last.result.isMerged else { return }
                changing = nil
                authority = last.authority
                pull = last.result
                checksCurrent = runs != nil
                if let runs { checks = runs.result }
                return
            } catch let refusal as CloudRefusal where refusal.code == "github_pr_changed" {
                guard pull == before else { return }
                changing = number
                pull = nil
                if attempt == 1 { throw refusal }
            }
        }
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
    func follow(after turn: ContinuousClock.Instant? = nil) async {
        // Merged requests stop polling. A read begun before the turn ended cannot settle its changes.
        if let turn, !Task.isCancelled {
            if let flight, let flightStarted, flightStarted < turn { await flight.value }
            guard !Task.isCancelled else { return }
            if let previous = workAfterMerge, previous.startedAt < turn { workAfterMerge = nil }
        }
        var round = 0
        while !Task.isCancelled {
            await read(again: true)
            guard let pause = pause(after: round) else { return }
            round = stage == .checking ? round + 1 : 0
            do { try await Task.sleep(for: pause) } catch { return }
        }
    }

    func markReady(allowed: () -> Bool) async -> Bool {
        await change(ready: true, allowed: allowed)
    }

    func merge(allowed: () -> Bool = { true }) async -> Bool {
        await change(ready: false, allowed: allowed)
    }

    private func change(ready: Bool, allowed: () -> Bool) async -> Bool {
        guard !merging, !missed, changing == nil, let before = pull, let authority, allowed(),
              let confirmed = reviewRevision, let target = confirmed.target, !target.isEmpty, before.canMerge == true else { return false }
        // GitHub can retarget a pull request without changing the checkout’s configured base.
        if let checkout = confirmed.checkout {
            guard authority.fields["repository"] == .string(checkout.repository),
                  checkout.id == nil || authority.fields["repositoryId"] == checkout.id.map(CloudJSONValue.string),
                  let branch = checkout.branch, authority.fields["branch"] == .string(branch),
                  authority.fields["baseBranch"] == .string(checkout.baseBranch) else { return false }
        } else if changes != nil { return false }
        merging = true
        refusal = nil
        defer { merging = false }
        do {
            let fresh: CloudGithubReply<CloudPullRequest> = try await transport.github(workspace, .get(before.number, repository: repository))
            guard allowed(), reviewRevision == confirmed, !missed, fresh.authorityCurrent,
                  self.authority == authority, authority == fresh.authority, pull == before, fresh.result.canMerge == true,
                  before.number == fresh.result.number, before.headSha == fresh.result.headSha, before.baseSha == fresh.result.baseSha,
                  target == fresh.result.baseBranch, !Task.isCancelled else {
                throw CloudRefusal(status: 409, code: "github_pr_changed")
            }
            pull = fresh.result
            if ready {
                guard before.state == .known(.draft), before.canMerge == true,
                      let call = CloudGithubCall.markReady(fresh.result, expected: fresh.authority, repository: repository)
                else { throw CloudRefusal(status: 409, code: "github_pr_changed") }
                let answer: CloudGithubReply<CloudPullRequest> = try await transport.github(workspace, call)
                guard answer.result.number == before.number, answer.authority == fresh.authority,
                      answer.result.headSha == before.headSha, answer.result.baseSha == before.baseSha,
                      answer.result.baseBranch == before.baseBranch,
                      answer.result.state == .known(.ready) else { throw CloudRefusal(status: 409, code: "github_pr_changed") }
                if answer.authorityCurrent, pull == fresh.result { pull = answer.result }
            } else {
                guard before.state == .known(.ready), fresh.result.state == .known(.ready),
                      case .ready(allowed: true) = PullRequestStage.of(fresh.result, checks: checks), let method = fresh.result.mergeMethod,
                      let call = CloudGithubCall.merge(fresh.result, method: method, expected: fresh.authority, repository: repository)
                else { throw CloudRefusal(status: 409, code: "github_merge_blocked") }
                let answer: CloudGithubReply<Merged> = try await transport.github(workspace, call)
                guard answer.authority == fresh.authority else { throw CloudRefusal(status: 409, code: "github_pr_changed") }
                if answer.authorityCurrent, pull == fresh.result, let merged = fresh.result.asMerged(at: now()) { pull = merged }
            }
            await read()
            return true
        } catch is CancellationError {
            return false
        } catch {
            refusal = ready ? String(localized: "Couldn’t mark this pull request ready. Check it on GitHub.") : Self.words(for: error)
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
