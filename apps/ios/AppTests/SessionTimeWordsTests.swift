import Testing
@testable import Zeros

/// Running times as the frames write them.
struct SessionTimeWordsTests {
    @Test(arguments: [(0, "0s"), (999, "0s"), (4_000, "4s"), (59_999, "59s"), (60_000, "1m 00s"), (80_000, "1m 20s"),
                      (124_000, "2m 04s"), (3_599_000, "59m 59s"), (3_600_000, "1h 00m"), (3_900_000, "1h 05m"),
                      (90_000_000, "25h 00m")])
    func aTimeIsShort(_ milliseconds: Int, _ words: String) {
        #expect(SessionTimeWords.text(milliseconds: milliseconds) == words)
    }

    @Test func aStartInTheFutureReadsAsTheBeginning() {
        #expect(SessionTimeWords.text(milliseconds: -2_500) == "0s")
    }
}
