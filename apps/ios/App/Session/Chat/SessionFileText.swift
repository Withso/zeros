import Foundation

/// A text file cut into rows and pieces, so that a page shows only the part you look at. Every row is one line high, so
/// the place of each is known without laying out the text.
nonisolated struct SessionFileText: Equatable, Sendable {
    /// Some rows in one text of their own.
    struct Piece: Equatable, Sendable {
        let firstRow: Int
        let rows: Int
        let code: String
        /// The numbers of its lines, one per row. A row that continues a long line has none.
        let numbers: String
    }

    static let rowsPerPiece = 200
    /// A longer line goes on in the next row: no view can be as wide as a whole packed script.
    static let longest = 600

    private(set) var pieces: [Piece] = []
    private(set) var rows = 0
    private(set) var lines = 0
    /// The widest row, in letters of a font whose letters are all as wide.
    private(set) var columns = 0
    /// The row each line begins in, where lines take more than one.
    private var starts: [Int] = []

    @concurrent static func read(_ text: String) async -> SessionFileText { SessionFileText(text) }

    init(_ text: String) {
        var code: [Substring] = [], numbers: [String] = []
        func close() {
            guard !code.isEmpty else { return }
            pieces.append(Piece(firstRow: rows - code.count, rows: code.count, code: code.joined(separator: "\n"),
                                numbers: numbers.joined(separator: "\n")))
            code.removeAll(keepingCapacity: true)
            numbers.removeAll(keepingCapacity: true)
        }
        func add(_ line: Substring) {
            lines += 1
            starts.append(rows)
            var rest = line, isFirst = true
            repeat {
                let end = rest.utf8.count <= Self.longest ? rest.endIndex
                    : rest.index(rest.startIndex, offsetBy: Self.longest, limitedBy: rest.endIndex) ?? rest.endIndex
                code.append(rest[..<end])
                numbers.append(isFirst ? String(lines) : "")
                columns = max(columns, Self.width(of: rest[..<end]))
                rows += 1
                isFirst = false
                rest = rest[end...]
                if code.count == Self.rowsPerPiece { close() }
            } while !rest.isEmpty
        }
        // By bytes: in Swift's own letters a Windows line end is one letter, which no "\n" would find.
        let bytes = text.utf8
        var start = bytes.startIndex
        while let end = bytes[start...].firstIndex(of: 10) {
            var last = end
            if last > start, bytes[bytes.index(before: last)] == 13 { last = bytes.index(before: last) }
            add(text[start..<last])
            start = bytes.index(after: end)
        }
        // The line end that closes a file begins no new line.
        if start < bytes.endIndex { add(text[start...]) }
        close()
    }

    /// The row of a line, counted from 1. Nil for a line the file doesn't have.
    func row(of line: Int) -> Int? { starts.indices.contains(line - 1) ? starts[line - 1] : nil }

    /// How many rows a line takes.
    func height(of line: Int) -> Int {
        guard let row = row(of: line) else { return 0 }
        return (starts.indices.contains(line) ? starts[line] : rows) - row
    }

    /// The pieces that show in a stretch of rows.
    func pieces(in shown: Range<Int>) -> Range<Int> {
        let first = max(0, shown.lowerBound / Self.rowsPerPiece)
        let last = min(pieces.count, (max(shown.upperBound, 0) + Self.rowsPerPiece - 1) / Self.rowsPerPiece)
        return first < last ? first..<last : 0..<0
    }

    /// The room a row takes: a tab goes to the next fourth place, and signs of other scripts are taken as two wide.
    private static func width(of row: Substring) -> Int {
        var width = 0
        for byte in row.utf8 {
            // The bytes after a sign's first one say nothing about its width.
            switch byte {
            case 9: width += 4 - width % 4
            case 0x80..<0xC0: continue
            default: width += byte < 0x80 ? 1 : 2
            }
        }
        return width
    }
}
