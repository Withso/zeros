import Testing
@testable import Zeros

/// The start on the board "Opening the app": the Mac's weave, once.
struct MarkMotionTests {
    @Test(arguments: 0..<4) func eachRowWeavesOnceAroundAndEndsWhereItBegan(row: Int) {
        let places = MarkMotion.places(row: row)
        // Four steps are the whole square, so the row stands on its own tiles again.
        #expect(places.first == 0 && places.last == (row.isMultiple(of: 2) ? 4 : -4))
        #expect(places == places.sorted(by: row.isMultiple(of: 2) ? (<) : (>)))
        #expect(places.count == MarkMotion.times.count)
    }

    @Test func aStepIsAGlideAndARest() {
        let times = MarkMotion.times.map { Int(($0 * MarkMotion.row * 1000).rounded()) }
        #expect(times == [0, 104, 132, 236, 264, 368, 396, 500])
        #expect(Int((MarkMotion.length * 1000).rounded()) == 656)
    }
}
