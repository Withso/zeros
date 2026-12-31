import Foundation
import Testing
import ZerosCore
@testable import Zeros

@MainActor struct SessionPillTests {
    @Test func statusAndLinesBelongToTheSameReview() {
        typealias Stage = PullRequestStage
        let cases: [(Stage, String, SessionPullRequestFace.Tone, Bool)] = [
            (.draft, "Draft", .quiet, true), (.open, "Open", .quiet, true), (.checking, "Open", .quiet, true),
            (.pending(3), "Checks running", .quiet, true), (.waitingForApproval(2), "Checks need approval", .quiet, false),
            (.waitingForReview, "Waiting for review", .quiet, true), (.behind, "Behind main", .quiet, true),
            (.blocked, "Blocked", .quiet, true), (.autoMerge, "Auto-merge on", .quiet, true),
            (.queued(position: 2), "In merge queue", .quiet, true), (.failed(2), "Checks failed", .bad, false),
            (.conflicts, "Merge conflicts", .bad, false), (.notMergeable, "Can’t be merged yet", .bad, false),
            (.ready(allowed: false), "Ready to merge", .good, true), (.merged, "Merged", .merged, false),
            (.closed, "Closed", .bad, false)
        ]
        let counts = SessionPillLines(added: 500, removed: 20)
        for (stage, words, tone, lines) in cases {
            let pill = SessionStatusPill(stage, number: 12, base: "main", lines: counts)
            #expect(pill.number == 12 && pill.words == words && pill.tone == tone)
            #expect(pill.lines == (lines ? counts : .none))
        }
        let new = SessionPillLines(added: 20, removed: 4)
        #expect(SessionStatusPill(.merged, number: 45, base: "main", lines: counts, afterMerge: new).lines == new)
        #expect(SessionStatusPill(.open, number: 12, base: "main", lines: .none, afterMerge: new).lines == .none)
    }

    @Test func neverAddUpAnIncompleteSideOrSubstituteAFileCount() {
        let files = WorkspaceChanges([
            ChangedFile(repositoryPath: "a", kind: .modified, additions: 11, deletions: 3),
            ChangedFile(repositoryPath: "b", kind: .added, additions: nil, deletions: 0)
        ])
        #expect(SessionPillLines(files) == SessionPillLines(added: nil, removed: 3))
        #expect(SessionPillLines(nil) == .none)
        #expect(SessionPillLines(added: 0, removed: -1) == .none)
        #expect(SessionPillLines.short(3_180) == "3,180")
        #expect(SessionPillLines.short(10_000) == "10k")
        #expect(SessionPillLines.short(12_401) == "12.4k")
        #expect(SessionStatusPill(files: 1, lines: .none).words == "1 file")
        #expect(SessionStatusPill(files: 10, lines: .none).words == "10 files")
    }

    @Test func conflictWinsAcrossRepositoriesRegardlessOfOrder() {
        let stages: [PullRequestStage] = [.merged, .open, .ready(allowed: true), .closed, .failed(1), .conflicts]
        let scores = stages.map { WorkspaceWork.priority($0, newWork: false) }
        #expect(scores.sorted() == scores && Set(scores).count == stages.count)
        #expect(WorkspaceWork.priority(.draft, newWork: false) == WorkspaceWork.priority(.open, newWork: false))
        #expect(WorkspaceWork.priority(.closed, newWork: false) < WorkspaceWork.priority(.notMergeable, newWork: false))
        #expect(WorkspaceWork.priority(.merged, newWork: true) < WorkspaceWork.priority(.open, newWork: false))
    }
}
