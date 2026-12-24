import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// The board's View menu (Home, Decision 3): how Home groups, what rows say, and the copy kept for the account.
struct WorkspaceViewTests {
    private static let now = Date(timeIntervalSince1970: 1_790_000_000)
    private static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    private struct Row {
        let id: String
        var repository = "example/project"
        var status = WorkspaceAgentStatus.idle
        var archived = false
        var pullRequest: PullRequestState?
        var daysAgo: Double? = 0
    }

    private func sections(_ rows: [Row], by grouping: WorkspaceGrouping) -> [[String]] {
        groups(rows, by: grouping).map { $0.rows.map(\.id) }
    }

    private func groups(_ rows: [Row], by grouping: WorkspaceGrouping) -> [RowGroup<Row>] {
        RowGroups.sections(rows, by: grouping, facts: { row in
            RowFacts(repository: row.repository, status: row.status, archived: row.archived, pullRequest: row.pullRequest,
                     updated: row.daysAgo.map { Self.now.addingTimeInterval(-$0 * 86_400) })
        }, now: Self.now, calendar: Self.calendar)
    }

    private func document(_ github: String?, repositories: [String]? = nil) throws -> CloudWorkspaceDocument {
        let extra = repositories?.enumerated().map { index, github in
            #"{"repository":"example/r\#(index)","checkoutPath":"/r\#(index)","branch":"b","baseBranch":"main","github":\#(github)}"#
        }
        let json = """
        {"id":"w","organizationId":"o","name":"Workspace","repository":"example/project","branch":"zeros/w",
         "baseBranch":"main",\(github.map { #""github":\#($0),"# } ?? "")"state":"stopped",
         "createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","placement":"cloud","version":2,
         \(extra.map { #""repositories":[\#($0.joined(separator: ","))],"# } ?? "")
         "capabilities":{"design":false,"browser":false,"simulators":false,"terminal":true,"files":true,"git":true,
         "agents":["codex"]}}
        """
        return try JSONDecoder().decode(CloudWorkspaceDocument.self, from: Data(json.utf8))
    }

    private func github(_ state: String?, number: Int? = 7) -> String {
        let pr = number.map(String.init) ?? "null"
        let value = state.map { #""\#($0)""# } ?? "null"
        return #"{"repositoryId":"r","baseBranch":"main","prNumber":\#(pr),"prState":\#(value),"prUrl":null}"#
    }

    @Test func repositoriesStandInTheOrderOfTheirLatestRowWithWhatNeedsYouFirst() {
        let rows = [Row(id: "a"), Row(id: "b", repository: "example/notes", status: .working),
                    Row(id: "c", status: .needsYou), Row(id: "old", archived: true), Row(id: "d", status: .needsYou),
                    Row(id: "e", repository: "example/notes")]
        #expect(groups(rows, by: .repository).map(\.key)
                == [.repository("example/project"), .repository("example/notes"), .archived])
        #expect(sections(rows, by: .repository) == [["c", "d", "a"], ["b", "e"], ["old"]])
        #expect(groups(rows, by: .repository).map(\.key.title) == ["project", "notes", "Archived"])
        #expect(groups([], by: .repository).isEmpty)
    }

    @Test func aRepositorySpelledInTwoWaysIsOneGroup() {
        let rows = [Row(id: "a", repository: "Example/project"), Row(id: "b"), Row(id: "c", repository: "Example/project")]
        #expect(groups(rows, by: .repository).map(\.key) == [.repository("Example/project")])
        #expect(sections(rows, by: .repository) == [["a", "b", "c"]])
    }

    @Test func whatNeedsYouComesFirstInEveryGroupButArchived() {
        let rows = [Row(id: "a", daysAgo: 0), Row(id: "b", status: .needsYou, daysAgo: 0),
                    Row(id: "old", archived: true), Row(id: "failed", status: .needsYou, archived: true)]
        #expect(sections(rows, by: .lastUpdated) == [["b", "a"], ["old", "failed"]])
        #expect(sections(rows, by: .pullRequest) == [["b", "a"], ["old", "failed"]])
    }

    @Test func statusGroupsFollowTheMacOrderWithArchivedLast() {
        let rows = [Row(id: "idle"), Row(id: "old", archived: true), Row(id: "busy", status: .working),
                    Row(id: "ask", status: .needsYou), Row(id: "idle2")]
        #expect(groups(rows, by: .status).map(\.key) == [.status(.needsYou), .status(.working), .status(.idle), .archived])
        #expect(sections(rows, by: .status) == [["ask"], ["busy"], ["idle", "idle2"], ["old"]])
    }

    @Test func pullRequestGroupsEndWithNoPullRequest() {
        let rows = [Row(id: "none"), Row(id: "merged", pullRequest: .merged), Row(id: "open", pullRequest: .open),
                    Row(id: "draft", pullRequest: .draft)]
        #expect(groups(rows, by: .pullRequest).map(\.key.title) == ["Open", "Draft", "Merged", "No pull request"])
        #expect(sections(rows, by: .pullRequest) == [["open"], ["draft"], ["merged"], ["none"]])
    }

    @Test func lastUpdatedGroupsByCalendarDay() {
        let rows = [Row(id: "now", daysAgo: 0), Row(id: "yesterday", daysAgo: 1), Row(id: "week", daysAgo: 4),
                    Row(id: "month", daysAgo: 20), Row(id: "old", daysAgo: 90), Row(id: "unknown", daysAgo: nil)]
        #expect(groups(rows, by: .lastUpdated).map(\.key.title)
                == ["Today", "Yesterday", "This week", "This month", "Older"])
        #expect(sections(rows, by: .lastUpdated) == [["now"], ["yesterday"], ["week"], ["month"], ["old", "unknown"]])
    }

    @Test func aFoldedGroupIsRememberedAndTheOldestAreForgotten() throws {
        var view = WorkspaceView()
        let group = RowGroupKey.repository("Example/Project")
        #expect(!view.folds(group))
        view.fold(group, true)
        view.fold(.archived, true)
        // The server can spell a repository's owner differently from one read to the next.
        #expect(view.folds(.repository("example/project")) && view.folds(.archived))
        #expect(WorkspaceView.decoded(try JSONEncoder().encode(view)) == view)
        view.fold(group, false)
        #expect(!view.folds(group) && view.folds(.archived))
        for index in 0..<WorkspaceView.mostFolded { view.fold(.repository("example/r\(index)"), true) }
        #expect(view.folded.count == WorkspaceView.mostFolded && !view.folds(.archived))
        #expect(view.folds(.repository("example/r0")))
    }

    @Test func theWorkspacesOpenedLastAreRememberedTheLatestFirst() throws {
        var view = WorkspaceView()
        for id in ["a", "b", "a"] { view.open(id) }
        #expect(view.opened == ["a", "b"])
        #expect(WorkspaceView.decoded(try JSONEncoder().encode(view)) == view)
        for index in 0..<WorkspaceView.mostOpened { view.open("w\(index)") }
        #expect(view.opened.count == WorkspaceView.mostOpened && !view.opened.contains("a"))
    }

    @Test func savedViewRoundTripsAndKeepsWhatAnotherVersionWrote() throws {
        var view = WorkspaceView()
        #expect(view.grouping == .repository && view.showPullRequests && view.folded.isEmpty)
        #expect(!view.showArchived && !view.compact)
        view.grouping = .pullRequest
        view.compact = true
        view.showPullRequests = false
        #expect(WorkspaceView.decoded(try JSONEncoder().encode(view)) == view)
        // A grouping this version doesn't know falls back to the default; the rest is kept.
        let newer = WorkspaceView.decoded(Data(#"{"grouping":"owner","showArchived":true,"extra":1}"#.utf8))
        #expect(newer?.grouping == .repository && newer?.showArchived == true && newer?.showPullRequests == true)
        #expect(WorkspaceView.decoded(Data("not json".utf8)) == nil)
        #expect(WorkspaceView.decoded(nil) == nil)
    }

    @Test func pullRequestsReadTheServerStates() throws {
        #expect(try document(github("ready")).pullRequest == .open)
        #expect(try document(github("draft")).pullRequest == .draft)
        #expect(try document(github("merged")).pullRequest == .merged)
        #expect(try document(github("closed")).pullRequest == .closed)
        // No number means no pull request yet. With one, any other state reads as open, as on the Mac.
        #expect(try document(github("ready", number: nil)).pullRequest == nil)
        #expect(try document(github("queued")).pullRequest == .open)
        #expect(try document(github(nil)).pullRequest == .open)
        #expect(try document(nil).pullRequest == nil)
        // Several repositories: the first in the Mac's order speaks for the row, and the repositories replace the
        // workspace's own pull request.
        #expect(try document(github("merged"), repositories: [github("ready")]).pullRequest == .open)
        #expect(try document(github("ready"), repositories: [github("merged")]).pullRequest == .merged)
        #expect(try document(github("ready"), repositories: [github("ready", number: nil)]).pullRequest == nil)
        #expect(try document(github("draft"), repositories: []).pullRequest == .draft)
        #expect(try document(nil, repositories: [github("closed"), github("draft")]).pullRequest == .draft)
        #expect(try document(nil).asleep)
    }

    @Test func aRowMarksEachPullRequestStateOnceWithItsCount() throws {
        #expect(try document(github("ready")).pullRequests == [PullRequestMark(state: .open, count: 1)])
        #expect(try document(nil).pullRequests.isEmpty)
        let several = try document(nil, repositories: [github("merged"), github("ready"), github("merged"),
                                                       github("draft", number: nil)])
        #expect(several.pullRequests == [PullRequestMark(state: .open, count: 1), PullRequestMark(state: .merged, count: 2)])
    }

    @Test func rowStatesFollowTheSidebarsWeight() {
        func state(failed: Bool = false, setup: Bool = false, waiting: Bool = false,
                   status: WorkspaceAgentStatus = .idle, archived: Bool = false, asleep: Bool = false) -> RowState {
            .of(machineFailed: failed, setupFailed: setup, waiting: waiting, status: status, archived: archived, asleep: asleep)
        }
        #expect(state(failed: true, waiting: true, status: .needsYou) == .failed)
        #expect(state(setup: true, status: .needsYou) == .setupFailed)
        #expect(state(waiting: true, status: .needsYou) == .needsYou)
        #expect(state(status: .working, asleep: true) == .working)
        #expect(state(status: .needsYou) == .finished)
        // Archive is its own flag, as on the Mac: a failed or stopped workspace with it is archived, not failed.
        #expect(state(archived: true, asleep: true) == .archived)
        #expect(state(failed: true, archived: true) == .archived)
        #expect(state(setup: true, archived: true) == .archived)
        #expect(state(asleep: true) == .asleep)
        #expect(state() == .idle)
        // The Mac's words. Nothing to report: the row says when it was last active.
        #expect(state(failed: true).word == "Cloud error" && state(setup: true).word == "Setup failed")
        #expect(state(waiting: true).word == "Needs input" && state(status: .needsYou).word == "Done")
        #expect(state(status: .working).word == "Working" && state(asleep: true).word == "Asleep")
        #expect(state().word == nil && state(archived: true).word == nil)
        #expect(state(waiting: true).speaks && state(status: .working).speaks)
        #expect(!state(asleep: true).speaks && !state().speaks && !state(archived: true).speaks)
    }
}
