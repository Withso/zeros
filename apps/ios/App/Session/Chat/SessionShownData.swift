import Foundation
import ZerosCore

/// The rows of a document, which its charts, tables and numbers share. Sliders have no switch here: the columns they make
/// are worked out with the number each one starts at.
nonisolated final class SessionShownData {
    typealias Fields = [String: CloudJSONValue]

    struct Cell {
        /// As a place in a chart.
        let name: String
        let number: Double?
        var words: String { number.map(SessionNumber.words) ?? name }

        init(_ number: Double) { self.init(SessionNumber.name(number), number) }
        private init(_ name: String, _ number: Double?) { (self.name, self.number) = (name, number) }

        init?(_ value: CloudJSONValue) {
            if let text = value.text {
                self.init(text, nil)
            } else if let number = value.shownNumber {
                self.init(number)
            } else {
                return nil
            }
        }
    }

    struct Slider {
        let name: String
        let value: Double
        fileprivate let input: Int
        fileprivate let output: String
        fileprivate let compute: @Sendable (Double, Double) -> Double
    }

    /// A number over a whole column, and what it is.
    struct Measure: Equatable {
        let words: String
        let detail: String
        let takesUnit: Bool
    }

    /// Nil for one without a name, which nothing can ask for.
    private let columns: [String?]
    let sliders: [Slider]
    private let rows: [[Cell?]]
    /// Tables have most of them in common.
    private lazy var cells: [[AttributedString]] = rows.map { $0.map { AttributedString($0?.words ?? SessionNumber.missing) } }

    init(_ document: Fields) {
        var columns = (document["columns"]?.arrayValue ?? []).prefix(32).map(\.text)
        let count = columns.count
        var sliders: [Slider] = []
        for control in (document["controls"]?.arrayValue ?? []).prefix(6).compactMap(\.objectValue) {
            guard let compute = Self.operations[control["operation"]?.text ?? ""], let value = control["value"]?.shownNumber,
                  let input = control["input"]?.text.flatMap(columns.firstIndex(of:)),
                  let output = control["output"]?.text, !columns.contains(output) else { continue }
            sliders.append(Slider(name: control["label"]?.shownLabel ?? output, value: value, input: input, output: output, compute: compute))
            // The next one can use it.
            columns.append(output)
        }
        rows = (document["rows"]?.arrayValue ?? []).prefix(2_000).compactMap(\.arrayValue).map { values in
            var row = (0..<count).map { $0 < values.count ? Cell(values[$0]) : nil }
            for slider in sliders {
                let number = row[slider.input]?.number.map { slider.compute($0, slider.value) }
                row.append(number.flatMap { $0.isFinite ? Cell($0) : nil })
            }
            return row
        }
        self.columns = columns
        self.sliders = sliders
    }

    private static let operations: [String: @Sendable (Double, Double) -> Double] = [
        "add": { $0 + $1 }, "subtract": { $0 - $1 }, "multiply": { $0 * $1 }, "divide": { $0 / $1 }, "percent": { $0 * (1 + $1 / 100) },
    ]

    private func column(_ name: String?) -> Int? { name.flatMap(columns.firstIndex(of:)) }

    private func numbers(_ column: Int) -> [Double?] { rows.map { $0[column]?.number } }

    private func name(_ row: [Cell?], _ column: Int) -> String { row[column]?.name ?? SessionNumber.missing }

    // MARK: Tables and charts

    /// All columns if none are named. Nil if there is nothing to show.
    func table(_ names: [String?]? = nil) -> [[AttributedString]]? {
        let shown = names?.compactMap(column).withoutDoubles ?? columns.indices.filter { columns[$0] != nil }
        guard !shown.isEmpty, !rows.isEmpty else { return nil }
        return [shown.map { AttributedString(columns[$0] ?? "") }] + cells.map { row in shown.map { row[$0] } }
    }

    /// Nil for a chart that can only be a table.
    func chart(_ part: Fields, title: String) -> SessionChart? {
        guard let x = column(part["x"]?.text) else { return nil }
        let y = (part["y"]?.arrayValue ?? []).compactMap { column($0.text) }.withoutDoubles
        let numbers = y.flatMap(numbers).compactMap { $0 }
        // Nobody measures more or less than that, and sums of such numbers are still numbers.
        guard !numbers.isEmpty, numbers.allSatisfy({ $0 == 0 || (1e-100...1e100).contains(abs($0)) }) else { return nil }
        let unit = part["unit"]?.shownLabel, group = column(part["group"]?.text)
        func chart(_ kind: SessionChart.Kind) -> SessionChart? {
            let labels = rows.map { name($0, x) }.withoutDoubles
            return series(labels, x, y, group).map { SessionChart(title: title, unit: unit, kind: kind, axis: columns[x] ?? "", labels: labels, series: $0) }
        }
        switch part["chart"]?.text {
        case "line": return chart(.line)
        case "area": return chart(.area)
        case "bar": return chart(.bar)
        case "stacked": return chart(.stacked)
        case "scatter": return cloud(title, unit, x, y, group)
        case "pie": return pie(title, unit, .pie, x, y[0])
        case "donut": return pie(title, unit, .donut, x, y[0])
        case "histogram": return histogram(title, unit, y[0])
        // By how much each step goes up or down.
        case "waterfall":
            return SessionChart(title: title, unit: unit, kind: .bar, axis: columns[x] ?? "", labels: rows.map { name($0, x) },
                                series: [.init(name: columns[y[0]] ?? "", numbers: self.numbers(y[0]))])
        default: return nil
        }
    }

    /// What stands at the same place is added up. Nil for more lines than there are colours.
    private func series(_ labels: [String], _ x: Int, _ y: [Int], _ group: Int?) -> [SessionChart.Series]? {
        let places = Dictionary(uniqueKeysWithValues: labels.enumerated().map { ($1, $0) })
        return split(y, group, into: labels.count) { places[name(rows[$0], x)] ?? 0 }
    }

    /// Each group and measure by itself. `place`: where a row's number goes.
    private func split(_ y: [Int], _ group: Int?, into count: Int, place: (Int) -> Int) -> [SessionChart.Series]? {
        let groups = group.map { group in rows.map { name($0, group) }.withoutDoubles } ?? [""]
        guard groups.count * y.count <= SessionChart.mostSeries else { return nil }
        var sums = [[Double?]](repeating: .init(repeating: nil, count: count), count: groups.count * y.count)
        for (index, row) in rows.enumerated() {
            let part = group.map { groups.firstIndex(of: name(row, $0)) ?? 0 } ?? 0
            for (measure, column) in y.enumerated() {
                guard let number = row[column]?.number else { continue }
                let line = part * y.count + measure, place = place(index)
                sums[line][place] = (sums[line][place] ?? 0) + number
            }
        }
        return sums.enumerated().map { index, numbers in
            let measure = columns[y[index % y.count]] ?? "", part = groups[index / y.count]
            return .init(name: group == nil ? measure : y.count == 1 ? part : "\(part) · \(measure)", numbers: numbers)
        }
    }

    /// Points that have a number in both directions.
    private func cloud(_ title: String, _ unit: String?, _ x: Int, _ y: [Int], _ group: Int?) -> SessionChart? {
        let places = numbers(x)
        guard rows.contains(where: { row in row[x]?.number != nil && y.contains { row[$0]?.number != nil } }),
              places.compactMap({ $0 }).allSatisfy({ $0 == 0 || (1e-100...1e100).contains(abs($0)) }),
              let series = split(y, group, into: rows.count, place: { $0 }) else { return nil }
        return SessionChart(title: title, unit: unit, kind: .scatter, axis: columns[x] ?? "",
                            labels: rows.map { $0[x]?.words ?? SessionNumber.missing }, series: series, places: places)
    }

    /// Nil when the numbers are no shares of one whole, or too many to tell apart.
    private func pie(_ title: String, _ unit: String?, _ kind: SessionChart.Kind, _ x: Int, _ y: Int) -> SessionChart? {
        let labels = rows.map { name($0, x) }.withoutDoubles
        guard labels.count <= SessionChart.mostSeries, let series = series(labels, x, [y], nil),
              numbers(y).allSatisfy({ ($0 ?? 0) >= 0 }) else { return nil }
        let chart = SessionChart(title: title, unit: unit, kind: kind, axis: columns[x] ?? "", labels: labels, series: series)
        return chart.total > 0 ? chart : nil
    }

    /// How many numbers lie in each of some equal ranges.
    private func histogram(_ title: String, _ unit: String?, _ y: Int) -> SessionChart {
        let numbers = numbers(y).compactMap { $0 }, low = numbers.min() ?? 0, range = (numbers.max() ?? 0) - low
        let count = range > 0 ? min(24, Int(Double(numbers.count).squareRoot().rounded(.up))) : 1
        let width = range > 0 && range / Double(count) > 0 ? range / Double(count) : 1
        var times = [Double](repeating: 0, count: count)
        for number in numbers { times[min(count - 1, max(0, Int((number - low) / width)))] += 1 }
        // Enough digits that no two ends look the same.
        let digits = min(12, max(0, 1 - Int(log10(width).rounded(.down))))
        func end(_ place: Int) -> String {
            let number = low + Double(place) * width
            if digits <= 2 || SessionNumber.isFarOut(abs(number)) { return SessionNumber.words(number) }
            let words = SessionNumber.words(number, digits: digits), last = words.lastIndex { $0 != "0" } ?? words.startIndex
            return String(words[last] == "." ? words[..<last] : words[...last])
        }
        return SessionChart(title: title, unit: nil, kind: .bar, axis: columns[y] ?? "",
                            labels: (0..<count).map { ["\(end($0)) – \(end($0 + 1))", unit].compactMap { $0 }.joined(separator: " ") },
                            series: [.init(name: String(localized: "Frequency"), numbers: times)])
    }

    // MARK: Numbers

    /// A number over a whole column. `period`: the column that the rows are ordered by. Nil for an unknown column or way.
    func measure(_ name: String, _ way: String, period: String?) -> Measure? {
        guard let column = column(name) else { return nil }
        let all = numbers(column), known = all.compactMap { $0 }, period = self.column(period) ?? 0
        func measure(_ number: Double?, _ detail: String) -> Measure {
            Measure(words: number.map(SessionNumber.words) ?? SessionNumber.missing, detail: detail, takesUnit: number != nil)
        }
        let rows = sessionCounted("^[\(self.rows.count) row](inflect: true)")
        switch way {
        case "sum": return measure(Self.sum(all), String(localized: "Total of \(rows)"))
        case "mean": return measure(Self.sum(all).map { $0 / Double(known.count) }, String(localized: "Average of \(rows)"))
        case "min": return measure(known.min(), String(localized: "Lowest of \(rows)"))
        case "max": return measure(known.max(), String(localized: "Highest of \(rows)"))
        case "count": return measure(Double(self.rows.count { $0[column] != nil }), String(localized: "Count of \(rows)"))
        case "last":
            return measure(trend(column, period).last { $0 != nil } ?? nil,
                           [String(localized: "Latest"), periods(period).last].compactMap { $0 }.joined(separator: " · "))
        case "change":
            let trend = trend(column, period).compactMap { $0 }, periods = periods(period)
            let change = trend.first.flatMap { $0 == 0 ? nil : ((trend.last ?? 0) - $0) / abs($0) * 100 }
            let words = change.flatMap { $0.isFinite ? ($0 > 0 ? "+" : "") + SessionNumber.words($0) + "%" : nil }
            let between = String(localized: "\(periods.first ?? SessionNumber.missing) to \(periods.last ?? SessionNumber.missing)")
            return Measure(words: words ?? SessionNumber.missing, detail: between, takesUnit: false)
        default: return nil
        }
    }

    /// Nil if there is nothing to add up.
    private static func sum(_ numbers: [Double?]) -> Double? {
        let known = numbers.compactMap { $0 }, sum = known.reduce(0, +)
        return known.isEmpty || !sum.isFinite ? nil : sum
    }

    private func periods(_ column: Int) -> [String] { rows.map { name($0, column) }.withoutDoubles }

    /// Rows can have the same period once for each group. Together they are one number.
    private func trend(_ column: Int, _ period: Int) -> [Double?] {
        if column == period { return numbers(column) }
        let parts = Dictionary(grouping: rows) { name($0, period) }
        return periods(period).map { Self.sum((parts[$0] ?? []).map { $0[column]?.number }) }
    }
}

nonisolated extension CloudJSONValue {
    var shownNumber: Double? {
        switch self {
        case .integer(let number): Double(number)
        case .number(let number): number.isFinite ? number : nil
        default: nil
        }
    }

    /// Words that name something.
    var shownLabel: String? {
        guard let label = text?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty else { return nil }
        return label
    }
}

private nonisolated extension Array where Element: Hashable {
    /// Each one where it comes first.
    var withoutDoubles: [Element] {
        var seen: Set<Element> = []
        return filter { seen.insert($0).inserted }
    }
}
