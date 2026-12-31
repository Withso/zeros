import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// Home's View menu, as on the Mac: how Home sorts and groups, what rows say, and the copy kept for the account.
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
        var pullRequests: [PullRequestState] = []
        var daysAgo: Double? = 0
        var madeDaysAgo: Double = 0
        var owner = WorkspaceOwner.mine
        var unread = false
        var draft = false
    }

    private func sections(_ rows: [Row], by grouping: WorkspaceGrouping) -> [[String]] {
        groups(rows, by: grouping).map { $0.rows.map(\.id) }
    }

    private func groups(_ rows: [Row], by grouping: WorkspaceGrouping) -> [RowGroup<Row>] {
        var view = WorkspaceView()
        view.grouping = grouping
        return groups(rows, in: view)
    }

    private func groups(_ rows: [Row], in view: WorkspaceView) -> [RowGroup<Row>] {
        func ago(_ days: Double) -> Date { Self.now.addingTimeInterval(-days * 86_400) }
        return RowGroups.sections(rows, in: view, organization: "org", facts: { row in
            RowFacts(name: row.id, repository: row.repository, status: row.status, archived: row.archived,
                     pullRequests: row.pullRequests, updated: row.daysAgo.map(ago), created: ago(row.madeDaysAgo),
                     owner: row.owner, unread: row.unread, draft: row.draft)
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

    /// The Mac's order inside every group; the repositories stay where they are, and so do archived rows.
    @Test func rowsFollowTheChosenOrderInEveryGroup() {
        let rows = [Row(id: "b10", daysAgo: 1, madeDaysAgo: 5), Row(id: "x", repository: "example/notes", daysAgo: 2),
                    Row(id: "C", status: .needsYou, daysAgo: 3, madeDaysAgo: 2), Row(id: "b9", daysAgo: 4, madeDaysAgo: 9),
                    Row(id: "new", archived: true, daysAgo: 5), Row(id: "a", status: .working, daysAgo: 6, madeDaysAgo: 1),
                    Row(id: "old", archived: true, daysAgo: 7)]
        func order(_ sort: WorkspaceSort, reversed: Bool = false, needsYouOnTop: Bool = false) -> [String] {
            var view = WorkspaceView()
            view.sort = sort
            view.reversed = reversed
            view.needsYouOnTop = needsYouOnTop
            let groups = groups(rows, in: view)
            #expect(groups.map(\.key) == [.repository("example/project"), .repository("example/notes"), .archived])
            #expect(groups.last?.rows.map(\.id) == ["new", "old"])
            return groups[0].rows.map(\.id)
        }
        #expect(order(.updated) == ["b10", "C", "b9", "a"])
        #expect(order(.updated, reversed: true) == ["a", "b9", "C", "b10"])
        #expect(order(.created) == ["a", "C", "b10", "b9"])
        #expect(order(.created, reversed: true) == ["b9", "b10", "C", "a"])
        // Numbers count as numbers and capitals don't matter.
        #expect(order(.name) == ["a", "b9", "b10", "C"])
        #expect(order(.name, reversed: true) == ["C", "b10", "b9", "a"])
        // What needs you stays on top whichever way the rest runs.
        #expect(order(.name, needsYouOnTop: true) == ["C", "a", "b9", "b10"])
        #expect(order(.updated, reversed: true, needsYouOnTop: true) == ["C", "a", "b9", "b10"])
    }

    @Test func rowsAlikeInTheChosenOrderKeepTheLatestFirst() {
        var view = WorkspaceView()
        view.sort = .created
        let rows = [Row(id: "b", madeDaysAgo: 1), Row(id: "a", madeDaysAgo: 1)]
        #expect(groups(rows, in: view).first?.rows.map(\.id) == ["b", "a"])
        view.reversed = true
        #expect(groups(rows, in: view).first?.rows.map(\.id) == ["b", "a"])
    }

    @Test func withoutGroupsThereIsOneListAndTheArchivedRowsAfterIt() {
        let rows = [Row(id: "a"), Row(id: "old", archived: true), Row(id: "b", repository: "example/notes", status: .needsYou)]
        #expect(groups(rows, by: .none).map(\.key) == [.all, .archived])
        #expect(sections(rows, by: .none) == [["b", "a"], ["old"]])
        #expect(groups([], by: .none).isEmpty)
    }

    /// A second grouping splits every group but Archived, in its own order, whatever the order you gave the groups.
    @Test func aSubgroupSplitsEveryGroupButArchived() {
        let rows = [Row(id: "a"), Row(id: "b", status: .working), Row(id: "c", repository: "example/notes"),
                    Row(id: "d", status: .needsYou), Row(id: "old", archived: true)]
        var view = WorkspaceView()
        view.subgrouping = .status
        view.showArchived = true
        view.arrange([.status(.idle), .status(.needsYou)])
        let split = groups(rows, in: view)
        #expect(split.map(\.key) == [.repository("example/project"), .repository("example/notes"), .archived])
        #expect(split[0].parts.map(\.key.title) == ["Needs you", "Working", "Idle"])
        #expect(split[0].parts.map { $0.rows.map(\.id) } == [["d"], ["b"], ["a"]])
        #expect(split[0].rows.map(\.id) == ["d", "a", "b"])
        #expect(split[1].parts.map(\.key.id) == ["repository:example/notes/status:idle"] && split[2].parts.isEmpty)
        // Each part folds by itself.
        view.fold(split[0].parts[2].key, true)
        #expect(view.folds(split[0].parts[2].key) && !view.folds(split[1].parts[0].key) && !view.folds(split[0].key))
        view.grouping = .none
        #expect(groups(rows, in: view).allSatisfy { $0.parts.isEmpty })
        // Never split by what it is already grouped by.
        view.grouping = .status
        #expect(view.subgrouping == .none)
    }

    @Test func groupsStandInYourOrderAndHiddenOnesLeave() {
        let rows = [Row(id: "a"), Row(id: "b", repository: "example/notes", status: .working),
                    Row(id: "c", repository: "example/tools"), Row(id: "old", archived: true)]
        var view = WorkspaceView()
        view.arrange([.repository("Example/Tools"), .repository("example/project")])
        view.showArchived = true
        #expect(groups(rows, in: view).map(\.key.title) == ["tools", "project", "notes", "Archived"])
        view.hide(.repository("example/tools"), true)
        #expect(groups(rows, in: view).map(\.key.title) == ["project", "notes", "Archived"])
        view.grouping = .status
        view.arrange([.status(.idle), .status(.working), .status(.needsYou)])
        view.hide(.status(.working), true)
        #expect(groups(rows, in: view).map(\.key.title) == ["Idle", "Archived"])
        #expect(view.includesArchived)
        view.hide(.archived, true)
        #expect(groups(rows, in: view).map(\.key.title) == ["Idle"] && !view.includesArchived)
        // Hidden as a status only: elsewhere the menu's switch decides, and the repositories kept their order.
        view.grouping = .repository
        #expect(groups(rows, in: view).map(\.key.title) == ["project", "notes", "Archived"])
        view.hide(.repository("example/tools"), false)
        #expect(groups(rows, in: view).map(\.key.title) == ["tools", "project", "notes", "Archived"])
        view.reset(.group, in: "org")
        #expect(groups(rows, in: view).map(\.key.title) == ["project", "notes", "tools", "Archived"])
        #expect(!view.changed(.group, in: "org"))
    }

    /// Every section can be put in order, also a hidden or an empty one. What a filter hides still counts.
    @Test func theArrangementListsEveryGroup() {
        let rows = [RowFacts(name: "a", repository: "example/project", status: .idle, archived: false, pullRequests: []),
                    RowFacts(name: "b", repository: "example/notes", status: .working, archived: false, pullRequests: []),
                    RowFacts(name: "c", repository: "example/project", status: .idle, archived: true, pullRequests: [])]
        func listed(_ view: WorkspaceView) -> [String] {
            RowGroups.arrangement(of: rows, in: view, now: Self.now, calendar: Self.calendar)
                .map { "\($0.key.title) \($0.count.map(String.init) ?? "-")" }
        }
        var view = WorkspaceView()
        view.statuses = [.working]
        view.hide(.repository("example/notes"), true)
        view.arrange([.repository("example/notes")])
        #expect(listed(view) == ["notes 1", "project 1"])
        view.grouping = .status
        view.hide(.archived, true)
        #expect(listed(view) == ["Needs you 0", "Working 1", "Idle 1", "Archived -"])
        // Showing these sections again leaves those of the other groupings hidden.
        view.unhide([.status(.working), .archived])
        #expect(!view.hides(.archived) && view.hides(.repository("example/notes")))
    }

    @Test func theOrderOfOtherGroupsIsKept() throws {
        var view = WorkspaceView()
        view.arrange([.repository("other/one"), .repository("other/two")])
        view.arrange([.repository("example/notes"), .repository("example/project")])
        #expect(view.inOrder([.repository("other/three"), .repository("other/two"), .repository("other/one")])
                == [.repository("other/one"), .repository("other/two"), .repository("other/three")])
        #expect(view.arranged.count == 4)
        view.hide(.archived, true)
        view.subgrouping = .recency
        #expect(WorkspaceView.decoded(try JSONEncoder().encode(view)) == view)
        view.arrange((0..<WorkspaceView.mostGroups).map { .repository("example/r\($0)") })
        #expect(view.arranged.count == WorkspaceView.mostGroups && view.arranged.first == "repository:example/r0")
    }

    @Test func aRepositorySpelledInTwoWaysIsOneGroup() {
        let rows = [Row(id: "a", repository: "Example/project"), Row(id: "b"), Row(id: "c", repository: "Example/project")]
        #expect(groups(rows, by: .repository).map(\.key) == [.repository("Example/project")])
        #expect(sections(rows, by: .repository) == [["a", "b", "c"]])
    }

    @Test func whatNeedsYouComesFirstInEveryGroupButArchived() {
        let rows = [Row(id: "a", daysAgo: 0), Row(id: "b", status: .needsYou, daysAgo: 0),
                    Row(id: "old", archived: true), Row(id: "failed", status: .needsYou, archived: true)]
        #expect(sections(rows, by: .recency) == [["b", "a"], ["old", "failed"]])
        #expect(sections(rows, by: .pullRequest) == [["b", "a"], ["old", "failed"]])
    }

    @Test func statusGroupsFollowTheMacOrderWithArchivedLast() {
        let rows = [Row(id: "idle"), Row(id: "old", archived: true), Row(id: "busy", status: .working),
                    Row(id: "ask", status: .needsYou), Row(id: "idle2")]
        #expect(groups(rows, by: .status).map(\.key) == [.status(.needsYou), .status(.working), .status(.idle), .archived])
        #expect(sections(rows, by: .status) == [["ask"], ["busy"], ["idle", "idle2"], ["old"]])
    }

    @Test func pullRequestGroupsEndWithNoPullRequest() {
        let rows = [Row(id: "none"), Row(id: "merged", pullRequests: [.merged]), Row(id: "open", pullRequests: [.open]),
                    Row(id: "draft", pullRequests: [.draft])]
        #expect(groups(rows, by: .pullRequest).map(\.key.title) == ["Open", "Draft", "Merged", "No pull request"])
        #expect(sections(rows, by: .pullRequest) == [["open"], ["draft"], ["merged"], ["none"]])
    }

    @Test func recencyGroupsByCalendarDay() {
        let rows = [Row(id: "now", daysAgo: 0), Row(id: "yesterday", daysAgo: 1), Row(id: "week", daysAgo: 4),
                    Row(id: "month", daysAgo: 20), Row(id: "old", daysAgo: 90), Row(id: "unknown", daysAgo: nil)]
        #expect(groups(rows, by: .recency).map(\.key.title)
                == ["Today", "Yesterday", "This week", "This month", "Older"])
        #expect(sections(rows, by: .recency) == [["now"], ["yesterday"], ["week"], ["month"], ["old", "unknown"]])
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
        for index in 0..<WorkspaceView.mostGroups { view.fold(.repository("example/r\(index)"), true) }
        #expect(view.folded.count == WorkspaceView.mostGroups && !view.folds(.archived))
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
        #expect(view.sort == .updated && !view.reversed && view.needsYouOnTop && view.grouping == .repository)
        #expect(!view.showProjectName && !view.showArchived && !view.compact && view.folded.isEmpty)
        view.sort = .name
        view.reversed = true
        view.needsYouOnTop = false
        view.grouping = .none
        view.showProjectName = true
        view.compact = true
        #expect(WorkspaceView.decoded(try JSONEncoder().encode(view)) == view)
        // What an earlier version saved is kept, but for the choice that is gone.
        let older = WorkspaceView.decoded(Data(#"{"grouping":"lastUpdated","showArchived":true,"showPullRequests":false}"#.utf8))
        #expect(older?.grouping == .recency && older?.showArchived == true && older?.needsYouOnTop == true)
        // A grouping this version doesn't know falls back to the default; the rest is kept.
        let newer = WorkspaceView.decoded(Data(#"{"grouping":"assignee","showArchived":true,"extra":1}"#.utf8))
        #expect(newer?.grouping == .repository && newer?.showArchived == true)
        #expect(WorkspaceView.decoded(Data("not json".utf8)) == nil)
        #expect(WorkspaceView.decoded(nil) == nil)
    }

    @Test func savedProjectNameChangesOnlyTheRootReset() throws {
        var view = WorkspaceView()
        view.showProjectName = true
        view.filter("example/notes", true, in: "other")
        let data = try JSONEncoder().encode(view)
        var saved = try #require(WorkspaceView.decoded(data))
        #expect(saved.showProjectName && saved.changed(.all, in: "org"))
        for page in [WorkspaceView.Menu.sort, .filter, .group, .subgroup, .repositories, .statuses, .owners, .pullRequests] {
            #expect(!saved.changed(page, in: "org"))
        }
        saved.reset(.all, in: "org")
        #expect(!saved.showProjectName && !saved.changed(.all, in: "org"))
        #expect(saved.changed(.repositories, in: "other"))
    }

    /// Each menu's Reset puts back its own choices, the View menu's all of them; neither touches folded groups.
    @Test func resetPutsBackTheChoicesOfItsMenu() {
        var view = WorkspaceView()
        view.fold(.archived, true)
        let start = view
        for menu in [WorkspaceView.Menu.all, .sort, .filter, .group, .show] { #expect(!view.changed(menu, in: "org")) }
        view.needsYouOnTop = false
        #expect(view.changed(.sort, in: "org") && view.changed(.all, in: "org") && !view.changed(.group, in: "org") && !view.changed(.show, in: "org"))
        view.grouping = .status
        view.showProjectName = true
        view.compact = true
        view.reset(.sort, in: "org")
        #expect(view.needsYouOnTop && view.grouping == .status && view.showProjectName && view.compact)
        view.reset(.group, in: "org")
        view.reset(.show, in: "org")
        #expect(!view.changed(.group, in: "org") && !view.changed(.show, in: "org") && view.changed(.all, in: "org"))
        view.reset(.all, in: "org")
        #expect(view == start && view.folds(.archived))
    }

    /// Filters add up, and the values of one are alternatives. A repository without a match keeps its heading, one that
    /// wasn't chosen loses it, and archived rows stay as they are.
    @Test func rowsShowWhenTheyFitEveryFilter() {
        let rows = [Row(id: "ask", status: .needsYou, unread: true),
                    Row(id: "busy", status: .working, pullRequests: [.open, .merged], draft: true),
                    Row(id: "idle", pullRequests: [.draft]), Row(id: "note", repository: "example/notes", draft: true),
                    Row(id: "old", archived: true)]
        func shown(_ edit: (inout WorkspaceView) -> Void) -> [String: [String]] {
            var view = WorkspaceView()
            edit(&view)
            return Dictionary(uniqueKeysWithValues: groups(rows, in: view).map { ($0.key.title, $0.rows.map(\.id)) })
        }
        let old = ["old"]
        #expect(shown { $0.statuses = [.working] } == ["project": ["busy"], "notes": [], "Archived": old])
        #expect(shown { $0.statuses = [.working, .needsYou] } == ["project": ["ask", "busy"], "notes": [], "Archived": old])
        // One of its pull requests is enough.
        #expect(shown { $0.pullRequests = [.merged] } == ["project": ["busy"], "notes": [], "Archived": old])
        #expect(shown { $0.pullRequests = [nil, .draft] }
                == ["project": ["ask", "idle"], "notes": ["note"], "Archived": old])
        #expect(shown { $0.statuses = [.idle]; $0.pullRequests = [.open] } == ["project": [], "notes": [], "Archived": old])
        #expect(shown { $0.statuses = [.working]; $0.hideEmptyGroups = true } == ["project": ["busy"], "Archived": old])
        #expect(shown { $0.filter("Example/Notes", true, in: "org") } == ["notes": ["note"], "Archived": old])
        #expect(shown { $0.filter("example/notes", true, in: "org"); $0.statuses = [.working] } == ["notes": [], "Archived": old])
        #expect(shown { $0.filter("example/notes", true, in: "org"); $0.filter("example/project", true, in: "org") }.count == 3)
        #expect(shown { $0.unreadOnly = true } == ["project": ["ask"], "notes": [], "Archived": old])
        #expect(shown { $0.draftOnly = true } == ["project": ["busy"], "notes": ["note"], "Archived": old])
        #expect(shown { $0.unreadOnly = true; $0.draftOnly = true } == ["project": [], "notes": [], "Archived": old])
        // Another organization's choice doesn't count here.
        #expect(shown { $0.filter("example/notes", true, in: "other") }.count == 3)
        #expect(shown { $0.grouping = .status; $0.statuses = [.working] } == ["Working": ["busy"], "Archived": old])
    }

    /// With team sharing: yours, then a teammate's that you follow. Without it nothing is left of a choice by owner.
    @Test func workspacesAreToldApartByTheirOwner() {
        let rows = [Row(id: "theirs", repository: "example/notes", owner: .following), Row(id: "yours")]
        #expect(groups(rows, by: .owner).map(\.key) == [.owner(.mine), .owner(.following)])
        #expect(sections(rows, by: .owner) == [["yours"], ["theirs"]])
        var view = WorkspaceView()
        view.owners = [.following]
        #expect(groups(rows, in: view).map { $0.rows.map(\.id) } == [["theirs"], []])
        #expect(view.withoutOwners == WorkspaceView())
        view.grouping = .owner
        view.subgrouping = .repository
        #expect(view.withoutOwners == WorkspaceView())
        view.grouping = .status
        view.subgrouping = .owner
        #expect(view.withoutOwners.grouping == .status && view.withoutOwners.subgrouping == .none)
    }

    @Test func repositoriesAreChosenForOneOrganization() throws {
        var view = WorkspaceView()
        view.filter("example/project", true, in: "org")
        view.filter("Example/Project", true, in: "org")
        view.filter("example/notes", true, in: "other")
        #expect(view.repositories == ["org": ["Example/Project"], "other": ["example/notes"]])
        view.statuses = [.idle]
        view.pullRequests = [nil, .closed]
        view.owners = [.following]
        view.unreadOnly = true
        view.draftOnly = true
        #expect(WorkspaceView.decoded(try JSONEncoder().encode(view)) == view)
        #expect(view.changed(.repositories, in: "org") && !view.changed(.repositories, in: "third"))
        view.reset(.statuses, in: "org")
        #expect(view.statuses.isEmpty && view.changed(.pullRequests, in: "org") && view.changed(.filter, in: "org"))
        view.reset(.filter, in: "org")
        #expect(!view.changed(.all, in: "org") && view.filters("example/notes", in: "other"))
        view.filter("example/notes", false, in: "other")
        #expect(view == WorkspaceView())
    }

    @Test func archivedRowsJoinTheListByStatusOrWhenShown() {
        var view = WorkspaceView()
        #expect(!view.includesArchived)
        view.grouping = .status
        #expect(view.includesArchived)
        view.grouping = .none
        #expect(!view.includesArchived)
        view.showArchived = true
        #expect(view.includesArchived)
    }

    @Test func pullRequestsReadTheServerStates() throws {
        #expect(try document(github("ready")).pullRequests.first?.state == .open)
        #expect(try document(github("draft")).pullRequests.first?.state == .draft)
        #expect(try document(github("merged")).pullRequests.first?.state == .merged)
        #expect(try document(github("closed")).pullRequests.first?.state == .closed)
        // No number means no pull request yet. With one, any other state reads as open, as on the Mac.
        #expect(try document(github("ready", number: nil)).pullRequests.first?.state == nil)
        #expect(try document(github("queued")).pullRequests.first?.state == .open)
        #expect(try document(github(nil)).pullRequests.first?.state == .open)
        #expect(try document(nil).pullRequests.first?.state == nil)
        // Several repositories: the first in the Mac's order speaks for the row, and the repositories replace the
        // workspace's own pull request.
        #expect(try document(github("merged"), repositories: [github("ready")]).pullRequests.first?.state == .open)
        #expect(try document(github("ready"), repositories: [github("merged")]).pullRequests.first?.state == .merged)
        #expect(try document(github("ready"), repositories: [github("ready", number: nil)]).pullRequests.first?.state == nil)
        #expect(try document(github("draft"), repositories: []).pullRequests.first?.state == .draft)
        #expect(try document(nil, repositories: [github("closed"), github("draft")]).pullRequests.first?.state == .draft)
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
