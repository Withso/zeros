import Foundation

/// An answer as plain lines, for selecting and sharing it: no marks, no colours, and what is written stays in its order.
nonisolated struct SessionPlainText: Equatable, Sendable {
    enum Style: Equatable, Sendable {
        case body, code
        /// 1 is the largest.
        case heading(Int)
        /// "•" or "2." before it, and how deep its list stands in others.
        case item(String, depth: Int)
    }

    struct Line: Equatable, Sendable {
        let text: String
        let style: Style
        /// It goes on with the line before: no gap between them.
        var follows = false
    }

    private(set) var lines: [Line] = []

    init(_ blocks: [SessionBlock]) { add(blocks, depth: 0) }

    init(text: String) { lines = [Line(text: text, style: .body)] }

    /// Everything in one text, for Share.
    var text: String {
        lines.enumerated().map { index, line in
            let gap = index == 0 ? "" : line.follows ? "\n" : "\n\n"
            guard case .item(let marker, let depth) = line.style else { return gap + line.text }
            let lead = String(repeating: "  ", count: depth) + (marker.isEmpty ? "" : marker + " ")
            return gap + lead + line.text
        }.joined()
    }

    private mutating func add(_ blocks: [SessionBlock], depth: Int) {
        for block in blocks {
            switch block {
            case .text(let text): lines.append(Line(text: String(text.characters), style: .body))
            case .heading(let level, let text): lines.append(Line(text: String(text.characters), style: .heading(level)))
            case .list(let items): add(items)
            case .quote(let blocks): add(blocks, depth: depth)
            case .code(let code, _): lines.append(Line(text: code, style: .code))
            case .table(let rows): add(rows, follows: false)
            case .chart(let chart):
                if !chart.title.isEmpty { lines.append(Line(text: chart.title, style: .body)) }
                add(chart.table, follows: !chart.title.isEmpty)
            case .page(let page): lines.append(Line(text: page.title, style: .body))
            case .picture(let picture): lines.append(Line(text: picture.name, style: .body))
            case .divider: continue
            }
        }
    }

    private mutating func add(_ rows: [[AttributedString]], follows: Bool) {
        for (index, row) in rows.enumerated() {
            lines.append(Line(text: SessionTableText.tabbed([row]), style: .body, follows: follows || index > 0))
        }
    }

    private mutating func add(_ items: [SessionBlock.Item]) {
        for (index, item) in items.enumerated() {
            let marker = item.checked.map { $0 ? "☑" : "☐" } ?? item.marker
            let first = lines.count
            add(item.blocks, depth: item.depth)
            guard first < lines.count else { continue }
            for place in first..<lines.count {
                let line = lines[place], tight = place > first || index > 0
                // Its first words stand behind the mark; a list inside it brings its own.
                guard case .body = line.style else {
                    if case .item = line.style { lines[place] = Line(text: line.text, style: line.style, follows: true) }
                    continue
                }
                lines[place] = Line(text: line.text, style: .item(place == first ? marker : "", depth: item.depth), follows: tight)
            }
        }
    }
}

nonisolated enum SessionTableText {
    /// Rows as lines and columns with tabs between them, which Numbers, Excel and Notes paste as a table.
    static func tabbed(_ rows: [[AttributedString]]) -> String {
        rows.map { row in
            row.map { cell in
                String(cell.characters).split(whereSeparator: { $0.isNewline || $0 == "\t" }).joined(separator: " ")
            }.joined(separator: "\t")
        }.joined(separator: "\n")
    }
}
