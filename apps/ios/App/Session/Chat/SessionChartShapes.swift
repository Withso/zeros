import Foundation

/// Where a chart's lines, points and bars stand. The places count from left to right, the numbers from the bottom to the top.
extension SessionChart {
    nonisolated struct Point: Equatable, Sendable {
        let place: Double
        let number: Double
        /// The piece of the line it belongs to. A missing number ends one.
        let piece: Int
    }

    nonisolated struct Bar: Equatable, Sendable, Identifiable {
        let id: Int
        let series: Int
        let from: Double
        let to: Double
        let low: Double
        let high: Double
        /// Its round end: at the top, at the bottom, or, for one inside a stack, none.
        let end: End?

        enum End: Equatable, Sendable { case top, bottom }
    }

    /// Bars have a room for each place, and lines go from the first place to the last one.
    nonisolated var width: ClosedRange<Double> {
        if kind == .bar || kind == .stacked { return 0...Double(max(1, labels.count)) }
        if kind == .scatter { return placeScale.range }
        return labels.count > 1 ? 0...Double(labels.count - 1) : -0.5...0.5
    }

    /// The points of one series.
    nonisolated func points(_ series: Series) -> [Point] {
        var piece = 0, points: [Point] = []
        for (index, number) in series.numbers.enumerated() {
            let place = kind == .scatter ? places[index] : Double(index)
            if let number, let place { points.append(Point(place: place, number: number, piece: piece)) } else { piece += 1 }
        }
        return points
    }

    /// The points that no line leads to, so each one needs a dot.
    nonisolated static func alone(_ points: [Point]) -> [Point] {
        points.indices.filter { index in
            (index == 0 || points[index - 1].piece != points[index].piece)
                && (index == points.count - 1 || points[index + 1].piece != points[index].piece)
        }.map { points[$0] }
    }

    /// Bars take three fifths of their room, no more than 24 points each, with 2 points between two that touch.
    nonisolated func bars(in size: CGSize) -> [Bar] {
        guard size.width > 0, size.height > 0, !labels.isEmpty else { return [] }
        let room = size.width / CGFloat(labels.count), beside = kind == .stacked ? 1 : series.count
        var gap: CGFloat = 2, wide = min(24, (room * 0.62 - gap * CGFloat(beside - 1)) / CGFloat(beside))
        if wide < 2 {
            gap = 0
            wide = min(24, room * 0.8 / CGFloat(beside))
        }
        let whole = wide * CGFloat(beside) + gap * CGFloat(beside - 1)
        let range = scale.range, point = (range.upperBound - range.lowerBound) / Double(size.height)
        var bars: [Bar] = []
        for place in labels.indices {
            let start = (CGFloat(place) + 0.5) * room - whole / 2
            func add(_ index: Int, at step: Int, from low: Double, to high: Double, end: Bar.End?) {
                let left = start + CGFloat(step) * (wide + gap)
                bars.append(Bar(id: bars.count, series: index, from: Double(left / room), to: Double((left + wide) / room), low: low, high: high,
                                end: end))
            }
            if kind == .stacked {
                // What is above zero and what is below it grow away from it.
                for isUp in [true, false] {
                    let parts = series.indices.filter { index in
                        series[index].numbers[place].map { isUp ? $0 > 0 : $0 < 0 } ?? false
                    }
                    var stands = 0.0
                    for index in parts {
                        let number = series[index].numbers[place] ?? 0, next = stands + number
                        // The gap is taken from the part above it, never more than half of that.
                        let cut = index == parts.first ? 0 : min(2 * point, abs(number) / 2)
                        let near = isUp ? stands + cut : stands - cut
                        add(index, at: 0, from: min(near, next), to: max(near, next), end: index != parts.last ? nil : isUp ? .top : .bottom)
                        stands = next
                    }
                }
            } else {
                for (step, one) in series.enumerated() {
                    guard let number = one.numbers[place], number != 0 else { continue }
                    add(step, at: step, from: min(0, number), to: max(0, number), end: number > 0 ? .top : .bottom)
                }
            }
        }
        return bars
    }

    /// The words under it, with how far from the left each one stands, from 0 to 1. More than sixteen would never fit.
    nonisolated var under: [(words: String, place: CGFloat)] {
        switch kind {
        case .pie, .donut: return []
        case .scatter:
            let scale = placeScale, whole = scale.range.upperBound - scale.range.lowerBound
            return scale.lines.map { ($0.words, CGFloat(($0.number - scale.range.lowerBound) / whole)) }
        case .bar, .stacked, .line, .area:
            guard let first = labels.first, let last = labels.last else { return [] }
            guard labels.count > 1 else { return [(first, 0.5)] }
            if labels.count > 16 { return [(first, 0), (last, 1)] }
            let isBars = kind == .bar || kind == .stacked
            return labels.enumerated().map { index, label in
                (label, isBars ? (CGFloat(index) + 0.5) / CGFloat(labels.count) : CGFloat(index) / CGFloat(labels.count - 1))
            }
        }
    }
}
