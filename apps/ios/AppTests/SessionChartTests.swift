import Foundation
import Testing
@testable import Zeros

private func chart(_ series: [Double?]..., kind: SessionChart.Kind = .line, unit: String? = nil, title: String = "Start",
                   places: [Double?] = []) -> SessionChart {
    SessionChart(title: title, unit: unit, kind: kind, axis: "Build", labels: series[0].indices.map { "\($0)" },
                 series: series.enumerated().map { .init(name: "S\($0)", numbers: $1) }, places: places)
}

/// The lines behind a chart, and its numbers in words.
struct SessionChartNumberTests {
    private func lines(_ numbers: Double?..., kind: SessionChart.Kind = .line) -> [String] { chart(numbers, kind: kind).scale.lines.map(\.words) }

    /// How high a number stands, from 0 to 1.
    private func height(_ number: Double, in chart: SessionChart) -> Double {
        let range = chart.scale.range
        return (number - range.lowerBound) / (range.upperBound - range.lowerBound)
    }

    @Test func linesStandAtRoundNumbers() {
        #expect(lines(1.9, 1.82, 0.8) == ["1.0", "1.5", "2.0"])
        #expect(lines(0, 38) == ["0", "20", "40"] && lines(-5.5, 3) == ["-5", "0", "5"] && lines(-12, -2) == ["-10", "-5", "0"])
        #expect(lines(0, 7) == ["0", "2", "4", "6", "8"] && lines(0, 6.5) == ["0", "2.5", "5.0", "7.5"] && lines(1995, 2024) == ["2000", "2010", "2020", "2030"])
    }

    @Test func noLineIsRounded() {
        #expect(lines(0, 0.001) == ["0", "0.0005", "0.0010"])
        #expect(lines(0, 70_000) == ["0", "25K", "50K", "75K"] && lines(0, 6_800_000) == ["0", "2.5M", "5.0M", "7.5M"])
        // Only a few of many: in thousands, all of these would look the same.
        #expect(lines(48_000, 48_010) == ["48,000", "48,005", "48,010"])
        #expect(lines(1_000_000, 1_000_002) == ["1,000,000", "1,000,001", "1,000,002"])
        #expect(lines(0, 1e-7) == ["0", "5e-8", "1e-7"] && lines(0, 1e20) == ["0", "5e19", "1e20"])
    }

    /// There is no half release.
    @Test func whatIsCountedHasWholeLines() {
        #expect(lines(0, 3) == ["0", "1", "2", "3"] && lines(-5, 3) == ["-4", "-2", "0", "2", "4"] && lines(1, 2) == ["1", "2"])
        #expect(lines(0, 25) == ["0", "10", "20", "30"] && lines(0, 70) == ["0", "25", "50", "75"])
    }

    @Test func whatBeginsNearZeroBeginsThere() {
        #expect(lines(2.1, 11.4) == ["0", "5", "10", "15"] && lines(4, 311) == ["0", "200", "400"])
        #expect(lines(8, 31).first == "10")
    }

    @Test func equalNumbersStandInTheMiddle() {
        for number in [5, -5, 0, 1e-9, 123_456_789] {
            let height = height(number, in: chart([number, number]))
            #expect(height >= 0.3 && height <= 0.7, "\(number)")
        }
        // The same for a person.
        #expect(lines(0.3, 0.3) == lines(0.1 + 0.2, 0.3))
    }

    @Test func whatHasAGroundBeginsAtZero() {
        for kind in [SessionChart.Kind.area, .bar, .stacked] {
            #expect(lines(8, 9, kind: kind) == ["0", "5", "10"] && lines(-8, -9, kind: kind) == ["-8", "-6", "-4", "-2", "0"])
            #expect(height(0, in: chart([8], kind: kind)) == 0 && lines(0, 0, nil, kind: kind).first == "0")
        }
    }

    @Test func aStackIsAsHighAsItsPartsTogether() {
        let stack = chart([4, -1], [5, -3], [nil, 2], kind: .stacked)
        #expect(stack.scale.lines.map(\.words) == ["0", "5", "10"] && stack.scale.range.lowerBound == -4)
    }

    @Test func everyChartHasThreeToFiveLinesAndAllItsNumbersBetweenThem() {
        var random = Numbers()
        for _ in 0..<3_000 {
            let size = pow(10, Double(Int.random(in: -12..<18, using: &random)))
            let numbers = (0..<5).map { _ in Double.random(in: -1..<1, using: &random) * size }
            let kind = [SessionChart.Kind.line, .area, .bar, .stacked, .scatter].randomElement(using: &random) ?? .line
            let chart = chart(numbers, kind: kind), scale = chart.scale, words = scale.lines.map(\.words)
            let isRight = (3...5).contains(words.count) && Set(words).count == words.count && scale.lines.last?.number == scale.range.upperBound
                && scale.lines.allSatisfy { scale.range.contains($0.number) } && numbers.allSatisfy(scale.range.contains)
            #expect(isRight, "\(kind) \(numbers) \(words)")
        }
    }

    @Test func numbersInWords() {
        for (number, words) in [(0, "0"), (-0.0, "0"), (1007, "1007"), (-2024.5, "-2024.5"), (48_210, "48,210"), (-1_234_567.891, "-1,234,567.89"),
                                (1.005, "1.01"), (0.1 + 0.2, "0.3"), (0.001234, "0.00123"), (-0.99999, "-1"), (1.5e-7, "1.5e-7"), (-3e20, "-3e20"),
                                (99.999, "100")] {
            #expect(SessionNumber.words(number) == words)
        }
        #expect(SessionNumber.words("1.9", unit: "s") == "1.9 s" && SessionNumber.words("12", unit: "%") == "12%")
        #expect(SessionNumber.words("12", unit: nil) == "12" && SessionNumber.words(nil, unit: "s") == "—")
        #expect(SessionNumber.name(1234.56789) == "1234.56789" && SessionNumber.name(998) == "998")
    }

    @Test func theTableHasARowForEachPlace() {
        let rows = chart([1.9, nil], [1, 2], unit: "s").table.map { $0.map { String($0.characters) } }
        #expect(rows == [["Build", "S0 (s)", "S1 (s)"], ["0", "1.9", "1"], ["1", "—", "2"]])
    }

    @Test func voiceOverHearsWhatItIsAbout() {
        #expect(chart([nil, 1.9, 0.8, nil], unit: "s").spoken == "Start. Chart, 1.9 s at 1, 0.8 s at 2")
        #expect(chart([12, 48], [24, 40], kind: .bar).spoken == "Start. Chart of S0 and S1, lowest 12, highest 48")
        #expect(chart([12, 48], kind: .bar, unit: "%", title: "").spoken == "Chart, lowest 12%, highest 48%")
    }

    /// The same numbers each time.
    private struct Numbers: RandomNumberGenerator {
        var state: UInt64 = 7
        mutating func next() -> UInt64 {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return state ^ (state >> 29)
        }
    }
}

/// Where lines, bars and the words under them stand.
struct SessionChartShapeTests {
    @Test func aMissingNumberIsAGapAndANumberAloneIsADot() {
        let chart = chart([1, 2, nil, 3, nil, 4, 5]), points = chart.points(chart.series[0])
        #expect(points.map(\.place) == [0, 1, 3, 5, 6] && points.map(\.piece) == [0, 0, 1, 2, 2])
        #expect(SessionChart.alone(points).map(\.number) == [3] && chart.width == 0...6)
    }

    @Test func barsStandInTheMiddleOfTheirRoomWithAGapBetweenThem() {
        let bars = chart([4, -2], [3, 0], kind: .bar).bars(in: CGSize(width: 200, height: 100))
        // A bar for zero isn't drawn.
        #expect(bars.map(\.series) == [0, 1, 0] && bars.map(\.end) == [.top, .top, .bottom])
        #expect(bars.map(\.low) == [0, 0, -2] && bars.map(\.high) == [4, 3, 0])
        #expect(abs(bars[0].from + bars[1].to - 1) < 1e-9 && abs((bars[1].from - bars[0].to) * 100 - 2) < 1e-9)
        #expect((bars[0].to - bars[0].from) * 100 <= 24.000001)
        // However many there are, none leaves its room.
        for count in [1, 40, 400, 2_000] {
            let many = chart([Double?](repeating: 1, count: count), [Double?](repeating: 1, count: count), kind: .bar).bars(in: CGSize(width: 300, height: 100))
            let isInside = many.count == 2 * count && many.enumerated().allSatisfy { index, bar in
                bar.from < bar.to && bar.from >= Double(index / 2) && bar.to <= Double(index / 2 + 1)
            }
            #expect(isInside, "\(count)")
        }
        #expect(chart([1], kind: .bar).bars(in: .zero).isEmpty)
    }

    @Test func aStackGrowsAwayFromZeroAndOnlyItsEndIsRound() {
        // 10 high, 100 points: a point is a tenth.
        let bars = chart([4, -1], [6, -3], kind: .stacked).bars(in: CGSize(width: 200, height: 140))
        #expect(bars.map(\.series) == [0, 1, 0, 1] && bars.map(\.end) == [nil, .top, nil, .bottom])
        #expect(bars[0].low == 0 && bars[0].high == 4 && bars[1].high == 10 && bars[3].low == -4)
        #expect(bars[1].low > 4 && bars[1].low < 4.5 && bars[3].high < -1 && bars[3].high > -1.5)
        #expect(bars[0].from == bars[1].from && bars[0].to == bars[1].to)
    }

    @Test func theFirstAndTheLastWordStayWhenNotAllFit() {
        func frames(_ widths: [CGFloat], _ places: [CGFloat], in width: CGFloat = 100) -> [[CGFloat]?] {
            SessionChartPlaces.frames(widths, at: places, in: width, edge: 0).map { $0.map { [$0.start, $0.width] } }
        }
        #expect(frames([20, 20, 20], [0, 0.5, 1]) == [[0, 20], [40, 20], [80, 20]])
        #expect(frames([40, 40, 40], [0, 0.5, 1]) == [[0, 40], nil, [60, 40]])
        #expect(frames([80, 10], [0, 1]) == [[0, 80], [90, 10]] && frames([80, 80], [0, 1]) == [[0, 46], [54, 46]])
        #expect(frames([200], [0.5]) == [[0, 100]] && frames([20], [0.5]) == [[40, 20]] && frames([], []).isEmpty)
        #expect(chart([Double?](repeating: 1, count: 17)).under.map(\.words) == ["0", "16"])
        #expect(chart([1, 1], kind: .bar).under.map(\.place) == [0.25, 0.75] && chart([1, 1]).under.map(\.place) == [0, 1])
    }

    @Test func namesGoOnInTheNextLine() {
        let all = SessionFlow.places([CGSize(width: 60, height: 10), CGSize(width: 60, height: 20), CGSize(width: 20, height: 10)], in: 100, across: 10, down: 5)
        #expect(all.places == [CGPoint(x: 0, y: 0), CGPoint(x: 0, y: 15), CGPoint(x: 70, y: 15)] && all.height == 35)
        #expect(SessionFlow.places([], in: 100, across: 10, down: 5).height == 0)
    }
}
