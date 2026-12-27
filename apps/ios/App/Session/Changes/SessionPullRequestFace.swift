import Foundation
import SwiftUI
import ZerosCore

/// What the line above the message field says of the workspace's changes: how the pull request stands, or how many files
/// changed while there is none, and the one step that comes next.
nonisolated struct SessionPullRequestFace: Equatable {
    enum Tone: Equatable { case quiet, good, bad, merged }
    enum Step: Equatable { case create, fix, resolve, merge, archive }

    let icon: String
    var tone = Tone.quiet
    let words: String
    var number: Int?
    var step: Step?
    /// Beside Merge the button already says that it's ready. VoiceOver keeps the full words.
    var shortWords: String?

    /// There are changes and no pull request.
    static func changes(_ count: Int) -> Self {
        Self(icon: "lucide-git-branch", words: count == 1 ? String(localized: "1 changed file") : String(localized: "\(count) changed files"),
             step: .create)
    }

    static func of(_ stage: PullRequestStage, number: Int?, base: String, checks: CloudPullRequestChecks? = nil,
                   mergeableState: String? = nil, newWork: Bool = false) -> Self {
        let open = "lucide-git-pull-request"
        let words = words(for: stage, base: base, checks: checks, mergeableState: mergeableState)
        return switch stage {
        case .merged: Self(icon: "lucide-git-merge", tone: .merged, words: words, number: number, step: newWork ? .create : .archive)
        case .closed: Self(icon: "lucide-git-pull-request-closed", words: words, number: number, step: .archive)
        case .draft: Self(icon: "lucide-git-pull-request-draft", words: words, number: number)
        case .ready(let allowed): Self(icon: open, tone: .good, words: words, number: number, step: allowed ? .merge : nil,
                                       shortWords: shortWarning(checks, mergeableState))
        // The number makes room for the button.
        case .failed: Self(icon: open, tone: .bad, words: words, step: .fix)
        case .conflicts: Self(icon: open, tone: .bad, words: words, step: .resolve)
        case .notMergeable: Self(icon: open, tone: .bad, words: words, number: number)
        default: Self(icon: open, words: words, number: number)
        }
    }

    private static func words(for stage: PullRequestStage, base: String, checks: CloudPullRequestChecks?, mergeableState: String?) -> String {
        switch stage {
        case .merged: String(localized: "Merged")
        case .closed: String(localized: "Closed")
        case .draft: String(localized: "Draft pull request")
        case .open, .checking: String(localized: "Pull request open")
        case .queued: String(localized: "In merge queue")
        case .autoMerge: String(localized: "Auto-merge on")
        case .ready: ready(checks, mergeableState)
        case .failed(let count): failure(count)
        case .notMergeable: String(localized: "Can’t be merged yet")
        case .waitingForApproval(let count):
            count == 1 ? String(localized: "1 check waits for approval") : String(localized: "\(count) checks wait for approval")
        case .pending(let count): count == 1 ? String(localized: "1 check pending") : String(localized: "\(count) checks pending")
        case .conflicts: String(localized: "Merge conflicts")
        case .behind: String(localized: "Behind \(base)")
        case .waitingForReview: String(localized: "Waiting for review")
        case .blocked: blocked(checks)
        }
    }

    private static func failure(_ count: Int) -> String {
        count == 1 ? String(localized: "1 check failed") : String(localized: "\(count) checks failed")
    }

    private static func shortWarning(_ checks: CloudPullRequestChecks?, _ mergeableState: String?) -> String? {
        let failed = checks?.checks.count { $0.outcome == .failed } ?? 0
        return failed > 0 ? failure(failed) : partialWarning(checks, mergeableState)
    }

    private static func partialWarning(_ checks: CloudPullRequestChecks?, _ mergeableState: String?) -> String? {
        guard let checks, checks.partial != nil, mergeableState?.lowercased() == "unstable" else { return nil }
        let visible = checks.total == nil || checks.total == checks.checks.count
            ? checks.checks.contains { $0.outcome != .passed }
            : (checks.failed ?? 0) + (checks.pending ?? 0) > 0
        return visible ? String(localized: "Some checks may be missing") : String(localized: "A check hasn't passed")
    }

    private static func blocked(_ checks: CloudPullRequestChecks?) -> String {
        let label = String(localized: "Blocked from merging")
        guard let unseen = checks?.partial?.unseen, !unseen.isEmpty else { return label }
        let names = unseen.prefix(2).joined(separator: ", ") + (unseen.count > 2 ? " +\(unseen.count - 2)" : "")
        return String(localized: "\(label) · \(names) not shown")
    }

    /// The Mac names confirmed optional checks first. A missing requirement never earns that label.
    private static func ready(_ checks: CloudPullRequestChecks?, _ mergeableState: String?) -> String {
        var parts = [String(localized: "Ready to merge")]
        let failed = checks?.checks.filter { $0.outcome == .failed } ?? []
        for optional in [true, false] {
            let group = failed.filter { $0.required == (optional ? false : nil) }
            let cancelled = group.count { $0.conclusion == "cancelled" }
            let failures = group.count - cancelled
            if failures > 0 {
                if optional {
                    parts.append(failures == 1 ? String(localized: "1 optional check failed") : String(localized: "\(failures) optional checks failed"))
                } else {
                    parts.append(failure(failures))
                }
            }
            if cancelled > 0 {
                if optional {
                    parts.append(cancelled == 1 ? String(localized: "1 optional check cancelled") : String(localized: "\(cancelled) optional checks cancelled"))
                } else {
                    parts.append(cancelled == 1 ? String(localized: "1 check cancelled") : String(localized: "\(cancelled) checks cancelled"))
                }
            }
        }
        if let warning = partialWarning(checks, mergeableState) { parts.append(lowered(warning)) }
        return parts.joined(separator: " · ")
    }

    /// The same in the pull request's own sheet, after the word that says whether it is open.
    static func line(_ stage: PullRequestStage, base: String, checks: CloudPullRequestChecks? = nil, mergeableState: String? = nil) -> String {
        switch stage {
        case .merged, .closed: words(for: stage, base: base, checks: checks, mergeableState: mergeableState)
        case .draft: String(localized: "Draft")
        case .open, .checking: String(localized: "Open")
        case .queued(let position?): String(localized: "Open, number \(position) in the merge queue")
        case .autoMerge: String(localized: "Open, merges by itself")
        default: String(localized: "Open, \(lowered(words(for: stage, base: base, checks: checks, mergeableState: mergeableState)))")
        }
    }

    private static func lowered(_ words: String) -> String { words.prefix(1).lowercased() + words.dropFirst() }

    /// Without a step this person can't take, or can't take now.
    func offering(_ allows: (Step) -> Bool) -> Self {
        guard let step, !allows(step) else { return self }
        var face = self
        face.step = nil
        return face
    }
}

extension SessionPullRequestFace.Tone {
    var color: Color {
        switch self {
        case .quiet: ZerosColor.secondary
        case .good: Color("green-text")
        case .bad: Color("red-text")
        case .merged: Color("violet-text")
        }
    }
}

extension SessionPullRequestFace.Step {
    var title: String {
        switch self {
        case .create: String(localized: "Create PR")
        case .fix: String(localized: "Fix checks")
        case .resolve: String(localized: "Resolve")
        case .merge: String(localized: "Merge")
        case .archive: String(localized: "Archive")
        }
    }
}

/// One check of the pull request, as its sheet lists it.
nonisolated struct SessionCheckLine: Equatable, Identifiable {
    let id: Int
    let name: String
    let outcome: CloudPullRequestChecks.Check.Outcome
    /// How long it took, or takes so far.
    let seconds: TimeInterval?
    /// Its page on the web.
    let page: URL?

    /// The checks that began or came to something, then those GitHub still waits for.
    static func all(_ checks: CloudPullRequestChecks?, now: Date) -> [Self] {
        guard let checks else { return [] }
        let known = checks.ordered.map { check in
            (check.name, check.outcome, check.duration(now: now), check.detailsUrl.flatMap(PullRequestWork.web))
        }
        let missing = (checks.expected ?? []).map { ($0.name, CloudPullRequestChecks.Check.Outcome.queued, TimeInterval?.none, URL?.none) }
        return (known + missing).enumerated().map { Self(id: $0.offset, name: $0.element.0, outcome: $0.element.1, seconds: $0.element.2, page: $0.element.3) }
    }

    /// Short enough for a row's end: seconds, from one minute on only minutes, and hours for the very long ones.
    var time: String? {
        guard let seconds, seconds >= 1 else { return nil }
        let whole = Int(seconds), minutes = whole / 60
        if minutes == 0 { return String(localized: "\(whole)s") }
        if minutes < 60 { return String(localized: "\(minutes)m") }
        return minutes % 60 == 0 ? String(localized: "\(minutes / 60)h") : String(localized: "\(minutes / 60)h \(minutes % 60)m")
    }

    /// For VoiceOver: "Build, passed, 6 minutes".
    var spoken: String {
        let state = switch outcome {
        case .passed: String(localized: "passed")
        case .failed: String(localized: "failed")
        case .running: String(localized: "running")
        case .queued: String(localized: "not started")
        case .waiting: String(localized: "waits for approval")
        }
        guard let seconds, seconds >= 1 else { return [name, state].joined(separator: ", ") }
        let units: Set<Duration.UnitsFormatStyle.Unit> = seconds < 60 ? [.seconds] : [.hours, .minutes]
        // Whole minutes, as the row shows them: left to itself the format rounds up.
        let took = Duration.seconds(seconds < 60 ? Int(seconds) : Int(seconds) / 60 * 60).formatted(.units(allowed: units, width: .wide))
        return [name, state, took].joined(separator: ", ")
    }
}
