import Testing
@testable import Zeros

/// The Mac's loader for waiting: `run-stream.tsx` gives its rows, its beat and its glide.
struct RunStreamTests {
    /// In hundredths of a tile: the curve ends within rounding of a whole one.
    private func shift(_ row: Int, _ time: Double) -> Int { Int((RunStreamMotion.shift(row: row, at: time) * 100).rounded()) }

    @Test func rowsGlideOneTileInTurnAndRest() {
        #expect(shift(0, 0) == 0 && (1..<100).contains(shift(0, 70)))
        #expect(shift(0, 140) == 100 && shift(0, 379) == 100)
        // The next row starts a beat later.
        #expect(shift(1, 95) == 0 && shift(1, 235) == 100)
        #expect(shift(3, 285) == 0 && shift(3, 425) == 100)
    }

    @Test(arguments: 0..<4) func aRoundEndsWhereItBegan(row: Int) {
        #expect(shift(row, Double(row) * RunStreamMotion.beat + 1520) == 400)
        #expect(RunStreamMotion.rows[row].count == [3, 2, 3, 2][row])
    }
}
