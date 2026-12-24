import Foundation
import Testing
@testable import Zeros

/// Rows give their age as the boards do: "3 days ago", and "3d" in a compact row.
struct RowAgeTests {
    private static let now = Date(timeIntervalSince1970: 1_790_000_000)

    @Test func shortAgesUseOneLetter() {
        #expect(RowAge.text(Self.now.addingTimeInterval(-20), now: Self.now) == "now")
        #expect(RowAge.text(Self.now.addingTimeInterval(-180), now: Self.now) == "3m")
        #expect(RowAge.text(Self.now.addingTimeInterval(-5 * 3600), now: Self.now) == "5h")
        #expect(RowAge.text(Self.now.addingTimeInterval(-2 * 86_400), now: Self.now) == "2d")
        #expect(RowAge.text(Self.now.addingTimeInterval(-64 * 86_400), now: Self.now) == "64d")
        #expect(RowAge.text(Self.now.addingTimeInterval(-800 * 86_400), now: Self.now) == "2y")
    }

    /// `now` is 21 September 2026, 14:13 UTC.
    @Test(arguments: [
        (20.0, "Now"), (180, "3 minutes ago"), (5 * 3600, "5 hours ago"), (11 * 3600, "11 hours ago"),
        // Half a day back the calendar day decides: 13 hours ago is still today, 18 hours ago is yesterday.
        (13 * 3600, "13 hours ago"), (18 * 3600, "Yesterday"), (3 * 86_400, "3 days ago"), (12 * 86_400, "12 days ago"),
        (15 * 86_400, "2 weeks ago"), (64 * 86_400, "2 months ago"), (400 * 86_400, "Last year"), (800 * 86_400, "2 years ago"),
    ] as [(Double, String)])
    func agesInWordsReadAsPeopleSayThem(seconds: Double, words: String) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        calendar.locale = Locale(identifier: "en_US")
        #expect(RowAge.words(Self.now.addingTimeInterval(-seconds), now: Self.now, calendar: calendar) == words)
    }

    /// Compact rows and full ones count the same days, so switching between them changes no age.
    @Test func bothFormsCountTheSameDays() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        func short(_ seconds: Double) -> String {
            RowAge.text(Self.now.addingTimeInterval(-seconds), now: Self.now, calendar: calendar)
        }
        // 13 hours ago is still today; 18 hours ago is yesterday; three days and 15 hours ago is the fourth day back.
        #expect(short(13 * 3600) == "13h" && short(18 * 3600) == "1d" && short(3 * 86_400 + 15 * 3600) == "4d")
    }

    @Test func aClockAheadOfTheServerReadsNow() {
        #expect(RowAge.text(Self.now.addingTimeInterval(90), now: Self.now) == "now")
        #expect(RowAge.words(Self.now.addingTimeInterval(90), now: Self.now) == "Now")
    }
}
