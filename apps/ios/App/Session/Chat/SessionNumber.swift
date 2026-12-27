import Foundation

/// Numbers as a person reads them: "1007", "48,210", "0.8", "1.5e-7".
nonisolated enum SessionNumber {
    /// Stands where a number is missing.
    static let missing = "—"

    /// Two digits behind the point, three that count below one.
    static func words(_ number: Double) -> String {
        let size = abs(number)
        if size == 0 { return "0" }
        if isFarOut(size) { return withPower(number) }
        // Rounded as it is written: for the computer, 1.005 is a little less than that.
        guard var written = decimal(number) else { return "\(number)" }
        var rounded = Decimal()
        NSDecimalRound(&rounded, &written, size < 1 ? 2 - Int(log10(size).rounded(.down)) : 2, .plain)
        return grouped("\(rounded)")
    }

    /// "1.9 s", "12%".
    static func words(_ words: String, unit: String?) -> String {
        guard let unit else { return words }
        return unit == "%" ? words + unit : "\(words) \(unit)"
    }

    static func words(_ number: Double?, unit: String?) -> String { number.map { words(words($0), unit: unit) } ?? missing }

    /// All its digits, as a name for a place in a chart.
    static func name(_ number: Double) -> String {
        guard !isFarOut(abs(number)) || number == 0, let written = decimal(number) else { return "\(number)" }
        return "\(written)"
    }

    /// So many digits behind the point, also when they are zeros.
    static func words(_ number: Double, digits: Int) -> String { grouped(String(format: "%.\(digits)f", number)) }

    /// So large or small that it would be mostly zeros.
    static func isFarOut(_ size: Double) -> Bool { size >= 1e15 || size < 1e-6 }

    static func withPower(_ number: Double) -> String {
        let parts = String(format: "%.2e", number).split(separator: "e")
        guard parts.count == 2, let front = Double(parts[0]), let power = Int(parts[1]) else { return "\(number)" }
        return String(format: "%g", front) + "e\(power)"
    }

    private static func decimal(_ number: Double) -> Decimal? { Decimal(string: "\(number)", locale: Locale(identifier: "en_US_POSIX")) }

    /// Four digits stay together, or a year would look like an amount.
    private static func grouped(_ words: String) -> String {
        let start = words.firstIndex(where: \.isNumber) ?? words.startIndex, end = words.firstIndex(of: ".") ?? words.endIndex
        let count = words.distance(from: start, to: end)
        guard count > 4 else { return words }
        let whole = words[start..<end].enumerated().map { place, digit in
            place > 0 && (count - place).isMultiple(of: 3) ? ",\(digit)" : "\(digit)"
        }
        return words[..<start] + whole.joined() + words[end...]
    }
}

/// The lines behind a chart, at three or four round numbers, or five whole ones.
nonisolated struct SessionChartScale: Equatable, Sendable {
    struct Line: Equatable, Sendable {
        let number: Double
        let words: String
    }

    let lines: [Line]
    /// From the lowest number to the highest line.
    let range: ClosedRange<Double>

    /// `low` is less than `high`, and not by a hair. `isWhole`: half a release or half a person says nothing.
    init(from low: Double, to high: Double, isWhole: Bool = false) {
        // A line that a number stands on, in spite of how the computer divides.
        let hair = 1e-9
        var ten = Int(log10(high - low).rounded(.down)) - 1
        while true {
            for (round, digits) in [(1.0, 0), (2, 0), (2.5, 1), (5, 0)] {
                var step = round * pow(10, Double(ten)), digits = digits
                if isWhole, step != step.rounded() {
                    // Two and a half: by twos then, and there can be a fifth line.
                    guard step > 2 else { continue }
                    (step, digits) = (2, 0)
                }
                let first = (low / step - hair).rounded(.up), last = (high / step - hair).rounded(.up)
                guard last - first < 4 || (isWhole && step == 2 && last - first == 4) else { continue }
                let numbers = stride(from: first, through: last, by: 1).map { $0 * step }
                lines = zip(numbers, Self.words(numbers, step: step, digits: digits - ten)).map(Line.init)
                range = low...max(high, numbers.last ?? high)
                return
            }
            ten += 1
        }
    }

    /// All in the same way, and none rounded: "0.5" and "1.0", or "2.5K" and "5.0K". `digits`: how many the step has
    /// behind the point.
    private static func words(_ numbers: [Double], step: Double, digits: Int) -> [String] {
        let largest = numbers.map(abs).max() ?? 0
        if largest >= 1e15 || step < 1e-6 { return numbers.map { $0 == 0 ? "0" : SessionNumber.withPower($0) } }
        let short = [("T", 12), ("B", 9), ("M", 6), ("K", 3)].first { _, power in
            largest >= max(10_000, pow(10, Double(power))) && digits + power <= 1
        }
        let (sign, power) = short ?? ("", 0)
        return numbers.map { number in
            number == 0 ? "0" : SessionNumber.words(number / pow(10, Double(power)), digits: max(0, digits + power)) + sign
        }
    }
}
