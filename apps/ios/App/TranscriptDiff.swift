import Foundation
import ZerosCore

/// An edit opened to its lines, as on the Chat board: removed lines on red, added lines on green, and the file's line
/// numbers where the provider reported them.
nonisolated enum ToolDiff {
    nonisolated struct Line: Equatable, Sendable {
        enum Change: Equatable, Sendable { case context, removed, added, gap }
        let change: Change
        /// The line's number in the file: the old file's for a removed line, the new file's for the others.
        let number: Int?
        let text: String
    }

    static let limit = 400
    /// Unchanged lines kept on each side of a change worked out here.
    static let context = 2
    /// A line longer than this is cut: the box scrolls sideways, but not forever.
    static let lineLimit = 400

    /// The changed middle of two texts with a little context around it. Without the file, line numbers are unknown;
    /// only a new file's lines are numbered.
    static func compare(old: String, new: String) -> [Line] {
        let a = split(old), b = split(new)
        var prefix = 0
        while prefix < a.count, prefix < b.count, a[prefix] == b[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < a.count - prefix, suffix < b.count - prefix, a[a.count - 1 - suffix] == b[b.count - 1 - suffix] {
            suffix += 1
        }
        let removed = Array(a[prefix..<(a.count - suffix)]), added = Array(b[prefix..<(b.count - suffix)])
        let created = a.isEmpty
        var middle: [Line]
        if removed.count * added.count <= 250_000 {
            middle = steps(removed, added)
        } else {
            // Too large to compare line by line here: the whole changed middle reads as replaced, as the counts do.
            middle = removed.map { Line(change: .removed, number: nil, text: String($0)) }
                + added.map { Line(change: .added, number: nil, text: String($0)) }
        }
        if created {
            middle = middle.enumerated().map { Line(change: $1.change, number: $0 + 1, text: $1.text) }
        }
        let before = a[max(0, prefix - context)..<prefix].map { Line(change: .context, number: nil, text: String($0)) }
        let afterStart = a.count - suffix
        let after = a[afterStart..<min(a.count, afterStart + context)].map { Line(change: .context, number: nil, text: String($0)) }
        return before + middle + after
    }

    /// Removed and added lines in reading order, a removal before the addition that replaces it, from the longest
    /// common run of lines.
    static func steps(_ x: [Substring], _ y: [Substring]) -> [Line] {
        let n = x.count, m = y.count
        var table = [[Int]](repeating: [Int](repeating: 0, count: m + 1), count: n + 1)
        for i in stride(from: n - 1, through: 0, by: -1) {
            for j in stride(from: m - 1, through: 0, by: -1) {
                table[i][j] = x[i] == y[j] ? table[i + 1][j + 1] + 1 : max(table[i + 1][j], table[i][j + 1])
            }
        }
        var lines: [Line] = []
        var i = 0, j = 0
        while i < n || j < m {
            if i < n, j < m, x[i] == y[j] {
                lines.append(Line(change: .context, number: nil, text: String(x[i])))
                i += 1
                j += 1
            } else if i < n, j == m || table[i + 1][j] >= table[i][j + 1] {
                lines.append(Line(change: .removed, number: nil, text: String(x[i])))
                i += 1
            } else {
                lines.append(Line(change: .added, number: nil, text: String(y[j])))
                j += 1
            }
        }
        return lines
    }

    private static func split(_ text: String) -> [Substring] {
        guard !text.isEmpty else { return [] }
        var lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        if lines.last?.isEmpty == true { lines.removeLast() }
        return lines
    }
}

extension CloudJSONValue {
    nonisolated var arrayValue: [CloudJSONValue]? { if case .array(let items) = self { items } else { nil } }
}
