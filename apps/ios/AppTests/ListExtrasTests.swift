import Foundation
import Testing
@testable import Zeros

/// Home's lists: repository chips to narrow one, and the workspaces that finished lately under Working.
struct ListExtrasTests {
    private static let now = Date(timeIntervalSince1970: 1_790_000_000)

    private struct Row {
        let id: String
        let working: Bool
        let minutesAgo: Double?
    }

    private func recent(_ rows: [Row]) -> [String] {
        ListExtras.recentlyFinished(rows, working: \.working, activity: { row in
            row.minutesAgo.map { Self.now.addingTimeInterval(-$0 * 60) }
        }, now: Self.now).map(\.id)
    }

    @Test func chipsListEachRepositoryOnceInRowOrder() {
        #expect(ListExtras.repositories(["a/one", "b/two", "a/one", "c/three"]) == ["a/one", "b/two", "c/three"])
    }

    @Test func oneRepositoryGetsNoChips() {
        #expect(ListExtras.repositories(["a/one", "a/one"]).isEmpty)
        #expect(ListExtras.repositories([]).isEmpty)
    }

    @Test func recentlyFinishedKeepsTheLastDayNewestFirstAndSkipsWorkingRows() {
        let rows = [
            Row(id: "old", working: false, minutesAgo: 25 * 60),
            Row(id: "hour", working: false, minutesAgo: 60),
            Row(id: "busy", working: true, minutesAgo: 1),
            Row(id: "now", working: false, minutesAgo: 0),
            Row(id: "unknown", working: false, minutesAgo: nil),
        ]
        #expect(recent(rows) == ["now", "hour"])
    }

    @Test func recentlyFinishedKeepsAtMostFive() {
        let rows = (1...8).map { Row(id: "r\($0)", working: false, minutesAgo: Double($0)) }
        #expect(recent(rows) == ["r1", "r2", "r3", "r4", "r5"])
    }

    @Test func aRowFromTheFutureIsNotRecent() {
        // A clock that runs ahead on the server must not pin a row to the top of the list.
        #expect(recent([Row(id: "ahead", working: false, minutesAgo: -120)]).isEmpty)
    }
}
