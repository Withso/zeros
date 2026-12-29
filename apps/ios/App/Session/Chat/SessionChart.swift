import Foundation

/// A chart in the chat: one number for each place and series. A cloud of points has two for each point.
nonisolated struct SessionChart: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case line, area, bar, stacked
        /// Its places are points from left to right.
        case scatter
        /// Shares of one whole. A donut says the whole in its middle.
        case pie, donut
    }

    struct Series: Equatable, Sendable {
        let name: String
        /// Nil where there is no number.
        let numbers: [Double?]
    }

    /// As many as there are colours.
    static let mostSeries = 8

    let title: String
    let unit: String?
    let kind: Kind
    /// What the places are: the name of their column.
    let axis: String
    let labels: [String]
    let series: [Series]
    /// Where each point of a cloud stands from left to right.
    var places: [Double?] = []

    /// Its numbers under each other, a row for each place. The first row is the head.
    var table: [[AttributedString]] {
        let behind = unit.map { " (\($0))" } ?? ""
        let head = [axis] + series.map { $0.name + behind }
        return ([head] + labels.indices.map { place in
            [labels[place]] + series.map { $0.numbers[place].map(SessionNumber.words) ?? SessionNumber.missing }
        }).map { $0.map { AttributedString($0) } }
    }

    /// The whole of a pie.
    var total: Double { series.first?.numbers.reduce(0) { $0 + ($1 ?? 0) } ?? 0 }

    /// "46%", by the place of a pie's piece.
    func share(_ place: Int) -> String {
        let part = (series.first?.numbers[place] ?? 0) / total
        return "\(Int((part * 100).rounded()))%"
    }

    /// The colours it needs: one for each series or piece.
    var names: [String] {
        guard kind == .pie || kind == .donut else { return series.map(\.name) }
        return labels.indices.map { "\(labels[$0])  \(share($0))" }
    }

    /// For VoiceOver: where one line begins and ends, a pie's shares, or between which numbers everything lies.
    var spoken: String {
        let name = title.isEmpty ? String(localized: "Chart") : String(localized: "\(title). Chart")
        let numbers = series.flatMap(\.numbers).compactMap { $0 }
        guard let low = numbers.min(), let high = numbers.max() else { return name }
        func said(_ number: Double) -> String { SessionNumber.words(number, unit: unit) }
        switch kind {
        case .pie, .donut:
            return "\(name), " + labels.indices.map { "\(labels[$0]) \(share($0))" }.joined(separator: ", ")
        case .line, .area:
            let known = labels.indices.filter { series[0].numbers[$0] != nil }
            guard series.count == 1, let first = known.first, let last = known.last, first < last else { break }
            return String(localized: "\(name), \(said(series[0].numbers[first] ?? 0)) at \(labels[first]), \(said(series[0].numbers[last] ?? 0)) at \(labels[last])")
        case .bar, .stacked, .scatter: break
        }
        let lines = series.count == 1 ? "" : String(localized: " of \(series.map(\.name).formatted(.list(type: .and)))")
        return name + lines + String(localized: ", lowest \(said(low)), highest \(said(high))")
    }

    /// Between which numbers it is drawn. What has a ground, such as a bar, begins at zero.
    var scale: SessionChartScale {
        var numbers = series.flatMap(\.numbers).compactMap { $0 }
        if kind == .stacked {
            numbers = labels.indices.flatMap { place in
                let here = series.compactMap { $0.numbers[place] }
                return [here.filter { $0 > 0 }.reduce(0, +), here.filter { $0 < 0 }.reduce(0, +)]
            }
        }
        return Self.scale(kind == .line || kind == .scatter ? numbers : numbers + [0], hasGround: kind != .line && kind != .scatter)
    }

    /// The same from left to right, for a cloud.
    var placeScale: SessionChartScale { Self.scale(places.compactMap { $0 }, hasGround: false) }

    private static func scale(_ numbers: [Double], hasGround: Bool) -> SessionChartScale {
        var low = numbers.min() ?? 0
        let high = numbers.max() ?? 0, largest = max(abs(low), abs(high)), isWhole = numbers.allSatisfy { $0 == $0.rounded() }
        // So near to zero that it begins there.
        if low > 0, low < (high - low) / 4 { low = 0 }
        // Closer together than this is the same number, and only the computer sees a difference.
        if high - low > largest * 1e-9 { return SessionChartScale(from: low, to: high, isWhole: isWhole) }
        // A straight line stands in the middle.
        if largest > 0 { return SessionChartScale(from: low - largest / 2, to: high + largest / 2) }
        return SessionChartScale(from: hasGround ? 0 : -1, to: 1)
    }
}
