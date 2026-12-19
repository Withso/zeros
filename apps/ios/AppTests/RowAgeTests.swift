import Foundation
import Testing
@testable import Zeros

/// Rows give their age as the boards do: "3m", not "3m ago".
struct RowAgeTests {
    private static let now = Date(timeIntervalSince1970: 1_790_000_000)

    @Test func shortAgesUseOneLetter() {
        #expect(RowAge.text(Self.now.addingTimeInterval(-20), now: Self.now) == "now")
        #expect(RowAge.text(Self.now.addingTimeInterval(-180), now: Self.now) == "3m")
        #expect(RowAge.text(Self.now.addingTimeInterval(-5 * 3600), now: Self.now) == "5h")
        #expect(RowAge.text(Self.now.addingTimeInterval(-2 * 86_400), now: Self.now) == "2d")
    }

    @Test func aClockAheadOfTheServerReadsNow() {
        #expect(RowAge.text(Self.now.addingTimeInterval(90), now: Self.now) == "now")
    }
}
