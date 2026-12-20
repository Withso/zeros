import Foundation
import ZerosCore

/// An edit opened to its lines, as on the Chat board: removed lines on red, added lines on green, and the file's line
/// numbers where the provider reported them.
nonisolated struct ToolDiff: Equatable, Sendable {
    nonisolated struct Line: Equatable, Sendable {
        enum Change: Equatable, Sendable { case context, removed, added, gap }
        let change: Change
        /// The line's number in the file: the old file's for a removed line, the new file's for the others.
        let number: Int?
        let text: String
    }

    let lines: [Line]
    /// Changed lines past the display limit, counted so the box can say so.
    let more: Int

    static let limit = 400
    /// Unchanged lines kept on each side of a change worked out here.
    static let context = 2
    /// A line longer than this is cut: the box scrolls sideways, but not forever.
    static let lineLimit = 400

    /// Claude's structured patch, with the file's real line numbers, else the edit's old and new text compared here.
    static func of(_ f: [String: CloudJSONValue], input: [String: CloudJSONValue]) -> ToolDiff? {
        if let hunks = f["rawOutput"]?.objectValue?["structuredPatch"]?.arrayValue, let diff = patch(hunks) { return diff }
        var pairs: [(old: String, new: String)] = []
        if case .array(let blocks) = f["content"] {
            for block in blocks {
                guard let item = block.objectValue, item["type"]?.text == "diff", let new = item["newText"]?.text else { continue }
                pairs.append((item["oldText"]?.text ?? "", new))
            }
        }
        if pairs.isEmpty, let new = input["new_string"]?.text { pairs.append((input["old_string"]?.text ?? "", new)) }
        guard !pairs.isEmpty else { return nil }
        var lines: [Line] = []
        for (index, pair) in pairs.enumerated() {
            if index > 0 { lines.append(Line(change: .gap, number: nil, text: "")) }
            lines += compare(old: pair.old, new: pair.new)
        }
        return lines.isEmpty ? nil : bounded(lines)
    }

    /// Hunks of `{oldStart, newStart, lines}`, each line led by " ", "-" or "+".
    static func patch(_ hunks: [CloudJSONValue]) -> ToolDiff? {
        var lines: [Line] = []
        for hunk in hunks {
            guard let fields = hunk.objectValue, var old = fields["oldStart"]?.integer, var new = fields["newStart"]?.integer,
                  let body = fields["lines"]?.arrayValue else { return nil }
            if !lines.isEmpty { lines.append(Line(change: .gap, number: nil, text: "")) }
            for line in body.compactMap(\.text) {
                let text = String(line.dropFirst())
                switch line.first {
                case "-":
                    lines.append(Line(change: .removed, number: old, text: text))
                    old += 1
                case "+":
                    lines.append(Line(change: .added, number: new, text: text))
                    new += 1
                // "\ No newline at end of file" says nothing a reader needs.
                case "\\": continue
                default:
                    lines.append(Line(change: .context, number: new, text: text))
                    old += 1
                    new += 1
                }
            }
        }
        return lines.isEmpty ? nil : bounded(lines)
    }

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

    private static func bounded(_ lines: [Line]) -> ToolDiff {
        let kept = lines.prefix(limit).map { line in
            line.text.count > lineLimit ? Line(change: line.change, number: line.number, text: String(line.text.prefix(lineLimit)) + "…")
                                        : line
        }
        let more = lines.dropFirst(limit).filter { $0.change == .added || $0.change == .removed }.count
        return ToolDiff(lines: Array(kept), more: more)
    }
}

extension CloudJSONValue {
    nonisolated var arrayValue: [CloudJSONValue]? { if case .array(let items) = self { items } else { nil } }
}
