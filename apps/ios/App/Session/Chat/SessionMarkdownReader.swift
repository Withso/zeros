import Foundation

nonisolated extension SessionBlock {
    /// Reads an agent's Markdown. The parts are found here, line by line, so that they stand right while the text is still
    /// written: an open code fence is already code, a task has its box, a picture stands between two paragraphs. What stands
    /// inside a line (bold, links, code) is read by `inline`, Apple's parser.
    static func parse(_ source: String) -> [SessionBlock] { parse(source, inline: SessionInline.read) }

    static func parse(_ source: String, picturesAsText: Bool = false, inline: (String) -> AttributedString) -> [SessionBlock] {
        guard source.utf8.count <= 1_000_000 else { return [.text(AttributedString(source))] }
        var lines = source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(SessionMarkdownLine.init)
        let addresses = SessionLinkNames(&lines)
        return withoutActuallyEscaping(inline) { inline in
            // A single long address can occur thousands of times, across many blocks.
            var remaining = 1_000_000 - source.utf8.count
            var reader = SessionMarkdownReader { inline(addresses.filled($0, remaining: &remaining)) }
            reader.picturesAsText = picturesAsText
            let blocks = reader.blocks(lines, level: 0)
            return remaining < 0 ? [.text(AttributedString(source))] : blocks
        }
    }
}

/// One line of Markdown, with how far it is indented.
nonisolated struct SessionMarkdownLine {
    let indent: Int
    /// The line without its indent.
    let text: Substring
    /// The line as it was written, while nothing is taken off its start: tabs stay tabs in code.
    private let written: Substring?

    init(_ line: Substring) { self.init(line, from: 0) }

    /// `column`: where the line begins on the page, which a tab depends on.
    private init(_ line: Substring, from column: Int) {
        var indent = 0
        var start = line.startIndex
        while start < line.endIndex, line[start] == " " || line[start] == "\t" {
            indent += line[start] == " " ? 1 : 4 - (column + indent) % 4
            start = line.index(after: start)
        }
        self.indent = indent
        text = line[start...]
        written = line
    }

    private init(indent: Int, text: Substring) {
        self.indent = indent
        self.text = text
        written = nil
    }

    var isBlank: Bool { text.isEmpty }

    /// The line `count` columns further left.
    func outdented(_ count: Int) -> Self { count == 0 ? self : Self(indent: max(0, indent - count), text: text) }

    /// What stands after the first `count` characters, as a line of its own.
    func after(_ count: Int) -> Self { Self(text.dropFirst(count), from: indent + count) }

    var whole: String { written.map(String.init) ?? String(repeating: " ", count: indent) + text }

    // MARK: What begins here

    /// Three or more backticks or tildes, and the language after them.
    var fence: (mark: Character, count: Int, language: String?)? {
        guard indent < 4, let mark = text.first, mark == "`" || mark == "~" else { return nil }
        let count = text.prefix { $0 == mark }.count
        let info = text.dropFirst(count).trimmingCharacters(in: .whitespaces)
        guard count >= 3, mark == "~" || !info.contains("`") else { return nil }
        return (mark, count, info.isEmpty ? nil : info.split(separator: " ").first.map(String.init))
    }

    func closes(_ mark: Character, _ count: Int) -> Bool {
        let end = text.prefix { $0 == mark }.count
        return indent < 4 && end >= count && text.dropFirst(end).allSatisfy(\.isWhitespace)
    }

    var heading: (level: Int, text: String)? {
        let level = text.prefix { $0 == "#" }.count
        let rest = text.dropFirst(level)
        guard indent < 4, (1...6).contains(level), rest.isEmpty || rest.first == " " || rest.first == "\t" else { return nil }
        var words = rest.trimmingCharacters(in: .whitespaces)
        // Closing marks, as in "## Title ##".
        let closed = String(words.reversed().drop { $0 == "#" }.reversed())
        if closed.isEmpty || closed.last == " " { words = closed.trimmingCharacters(in: .whitespaces) }
        return (level, words)
    }

    var isDivider: Bool {
        guard indent < 4, let mark = text.first, "-*_".contains(mark) else { return false }
        let marks = text.filter { !$0.isWhitespace }
        return marks.count >= 3 && marks.allSatisfy { $0 == mark }
    }

    /// A line under a paragraph that makes it a heading. One or two marks are more likely a list that begins.
    var underline: Int? {
        let marks = text.trimmingCharacters(in: .whitespaces)
        guard indent < 4, marks.count >= 3 else { return nil }
        return marks.allSatisfy { $0 == "=" } ? 1 : marks.allSatisfy { $0 == "-" } ? 2 : nil
    }

    var isQuote: Bool { indent < 4 && text.first == ">" }

    /// The marker of a list's item: a bullet, or a number and its sign.
    var item: (number: Int?, sign: Character, width: Int)? {
        guard indent < 4, let first = text.first, !isDivider else { return nil }
        let digits = text.prefix { $0.isASCII && $0.isNumber }
        let width: Int
        if "-*+".contains(first) {
            width = 1
        } else {
            guard (1...9).contains(digits.count), let sign = text.dropFirst(digits.count).first, sign == "." || sign == ")" else { return nil }
            width = digits.count + 1
        }
        guard let after = text.dropFirst(width).first else { return (Int(digits), text.last ?? first, width) }
        guard after == " " || after == "\t" else { return nil }
        return (Int(digits), text[text.index(text.startIndex, offsetBy: width - 1)], width)
    }

    /// Whether a paragraph ends before this line although no empty line stands between them.
    var endsParagraph: Bool {
        if fence != nil || heading != nil || isDivider || isQuote { return true }
        guard let item, text.count > item.width else { return false }
        return item.number == nil || item.number == 1
    }
}

/// The lines of a quote or an item, and whether its last paragraph may go on in a line without the mark or the indent.
private nonisolated struct SessionInnerLines {
    private(set) var lines: [SessionMarkdownLine] = []
    private(set) var isParagraph = false
    private var fence: (mark: Character, count: Int)?

    mutating func add(_ line: SessionMarkdownLine) {
        lines.append(line)
        if let open = fence {
            isParagraph = false
            if line.closes(open.mark, open.count) { fence = nil }
        } else if let begin = line.fence {
            isParagraph = false
            fence = (begin.mark, begin.count)
        } else {
            isParagraph = !line.isBlank && line.heading == nil && !line.isDivider
        }
    }
}

nonisolated struct SessionMarkdownReader {
    let inline: (String) -> AttributedString
    var picturesAsText = false
    /// Review notes can hide an opening fence. Report each literal line in source order.
    var codeLine: ((Substring) -> Bool)?
    private var pictures = 0

    init(inline: @escaping (String) -> AttributedString) { self.inline = inline }

    /// Lists and quotes hold lines of their own, `level` deep. Past a depth nobody writes they are plain text.
    mutating func blocks(_ lines: [SessionMarkdownLine], level: Int) -> [SessionBlock] {
        var blocks: [SessionBlock] = []
        var at = 0
        while at < lines.count {
            let line = lines[at]
            if line.isBlank {
                at += 1
            } else if line.fence != nil {
                guard codeLine?(line.text) != false else { at += 1; continue }
                blocks.append(code(lines, &at))
            } else if line.indent >= 4 {
                blocks.append(indentedCode(lines, &at))
            } else if let heading = line.heading {
                blocks.append(.heading(heading.level, inline(heading.text)))
                at += 1
            } else if line.isDivider {
                blocks.append(.divider)
                at += 1
            } else if level < 12, line.isQuote {
                blocks.append(quote(lines, &at, level))
            } else if level < 12, line.item != nil {
                blocks.append(list(lines, &at, level))
            } else if let table = table(lines, &at) {
                blocks.append(table)
            } else {
                blocks += paragraph(lines, &at)
            }
        }
        return blocks
    }

    private func code(_ lines: [SessionMarkdownLine], _ at: inout Int) -> SessionBlock {
        guard let fence = lines[at].fence else { return .divider }
        let indent = lines[at].indent
        at += 1
        var body: [String] = []
        var isOpen = true
        while at < lines.count, isOpen {
            if lines[at].closes(fence.mark, fence.count) { isOpen = false } else {
                _ = codeLine?(lines[at].text)
                body.append(lines[at].outdented(indent).whole)
            }
            at += 1
        }
        // The first marks of the closing fence, while the text is still written.
        if isOpen, let last = body.last, !last.isEmpty, last.allSatisfy({ $0 == fence.mark }) { body.removeLast() }
        if isOpen, body.last == "" { body.removeLast() }
        return .code(body.joined(separator: "\n"), language: fence.language)
    }

    private func indentedCode(_ lines: [SessionMarkdownLine], _ at: inout Int) -> SessionBlock {
        var body: [String] = []
        while at < lines.count, lines[at].isBlank || lines[at].indent >= 4 {
            _ = codeLine?(lines[at].text)
            body.append(lines[at].outdented(4).whole)
            at += 1
        }
        while body.last?.allSatisfy(\.isWhitespace) == true { body.removeLast() }
        return .code(body.joined(separator: "\n"), language: nil)
    }

    private mutating func quote(_ lines: [SessionMarkdownLine], _ at: inout Int, _ level: Int) -> SessionBlock {
        var inner = SessionInnerLines()
        while at < lines.count {
            let line = lines[at]
            guard line.isQuote || inner.isParagraph && !line.isBlank && !line.endsParagraph else { break }
            inner.add(line.isQuote ? line.after(1).outdented(1) : line)
            at += 1
        }
        // GitHub's notes: "[!NOTE]" alone on the first line.
        let titles = ["[!note]": "Note", "[!tip]": "Tip", "[!important]": "Important", "[!warning]": "Warning", "[!caution]": "Caution"]
        if let title = inner.lines.first.flatMap({ titles[$0.text.trimmingCharacters(in: .whitespaces).lowercased()] }) {
            return .quote([.text(inline("**\(title)**"))] + blocks(Array(inner.lines.dropFirst()), level: level + 1))
        }
        return .quote(blocks(inner.lines, level: level + 1))
    }

    private mutating func list(_ lines: [SessionMarkdownLine], _ at: inout Int, _ level: Int) -> SessionBlock {
        var items: [SessionBlock.Item] = []
        guard let first = lines[at].item else { return .list([]) }
        var number = first.number ?? 0
        while at < lines.count, let item = lines[at].item, item.sign == first.sign, (item.number == nil) == (first.number == nil) {
            let after = lines[at].after(item.width)
            // One space belongs to the marker, up to four are how far the words stand in. More begin a code block.
            let gap = after.isBlank || after.indent > 4 ? 1 : after.indent
            let column = lines[at].indent + item.width + gap
            var inner = SessionInnerLines()
            inner.add(after.outdented(gap))
            at += 1
            while at < lines.count {
                let line = lines[at]
                let goesOn = line.isBlank || line.indent >= column || inner.isParagraph && !line.endsParagraph && line.item == nil
                guard goesOn else { break }
                inner.add(line.outdented(column))
                at += 1
            }
            add(inner.lines, marker: first.number == nil ? "•" : "\(number).", to: &items, level)
            number += 1
        }
        return .list(items)
    }

    /// Adds an item, and the lists inside it as items further in.
    private mutating func add(_ lines: [SessionMarkdownLine], marker: String, to items: inout [SessionBlock.Item], _ level: Int) {
        var lines = lines
        var checked: Bool?
        if let first = lines.first, ["[ ] ", "[x] ", "[X] "].contains(first.text.prefix(4)) {
            checked = !first.text.hasPrefix("[ ]")
            lines[0] = first.after(4)
        }
        var marker = checked == nil ? marker : ""
        var own: [SessionBlock] = []
        var isFirst = true
        func flush() {
            guard isFirst || !own.isEmpty else { return }
            items.append(.init(marker: marker, checked: checked, depth: 0, blocks: own))
            // Words after an inner list belong to the item, and it has its marker already.
            (own, marker, checked, isFirst) = ([], "", nil, false)
        }
        for block in blocks(lines, level: level + 1) {
            guard case .list(let inner) = block else { own.append(block); continue }
            flush()
            items += inner.map { .init(marker: $0.marker, checked: $0.checked, depth: $0.depth + 1, blocks: $0.blocks) }
        }
        flush()
    }

    private func table(_ lines: [SessionMarkdownLine], _ at: inout Int) -> SessionBlock? {
        guard Self.isTable(lines, at) else { return nil }
        let head = Self.cells(lines[at].text)
        var rows = [head]
        at += 2
        while at < lines.count, !lines[at].isBlank, !lines[at].endsParagraph {
            let cells = Self.cells(lines[at].text).prefix(head.count)
            rows.append(cells + Array(repeating: "", count: head.count - cells.count))
            at += 1
        }
        return .table(rows.map { $0.map(inline) })
    }

    /// A row with a line of dashes under it that has as many columns.
    private static func isTable(_ lines: [SessionMarkdownLine], _ at: Int) -> Bool {
        guard at + 1 < lines.count, lines[at].text.contains("|"), lines[at + 1].text.contains("|") || lines[at + 1].text.contains(":"),
              lines[at + 1].text.allSatisfy({ "|:- \t".contains($0) }) else { return false }
        let marks = cells(lines[at + 1].text)
        return marks.count == cells(lines[at].text).count && marks.allSatisfy { cell in
            let dashes = cell.drop { $0 == ":" }.prefix { $0 == "-" }
            return !dashes.isEmpty && cell.filter { $0 == "-" }.count == dashes.count && !cell.contains(" ")
        }
    }

    static func cells(_ line: Substring) -> [String] {
        var cells: [String] = []
        var cell = ""
        var isEscaped = false
        for character in line {
            if character == "|", !isEscaped {
                cells.append(cell)
                cell = ""
            } else {
                if character == "|" { cell.removeLast() }
                cell.append(character)
            }
            isEscaped = character == "\\" && !isEscaped
        }
        cells.append(cell)
        cells = cells.map { $0.trimmingCharacters(in: .whitespaces) }
        if cells.count > 1, cells.first == "" { cells.removeFirst() }
        if cells.count > 1, cells.last == "" { cells.removeLast() }
        return cells
    }

    private mutating func paragraph(_ lines: [SessionMarkdownLine], _ at: inout Int) -> [SessionBlock] {
        var words: [String] = []
        while at < lines.count, !lines[at].isBlank {
            if !words.isEmpty {
                if let level = lines[at].underline {
                    at += 1
                    return [.heading(level, inline(words.joined(separator: " ")))]
                }
                if lines[at].endsParagraph || Self.isTable(lines, at) { break }
            }
            // A line that ends is a line that ends here too, as on the Mac and in every chat. "\" says so once more.
            var line = lines[at].text.trimmingCharacters(in: .whitespaces)
            if line.hasSuffix("\\"), at + 1 < lines.count, !lines[at + 1].isBlank { line.removeLast() }
            words.append(line)
            at += 1
        }
        return SessionInline.pictures(in: words.joined(separator: "\n")).compactMap { part in
            switch part {
            case .words(let words): return .text(inline(words))
            case .picture(let name, let source):
                if picturesAsText { return .text(AttributedString(name.isEmpty ? String(localized: "Image") : name)) }
                pictures += 1
                // A web address or a path tells pictures of two messages apart; a picture's own bytes are too long for that.
                let place: String = switch source {
                case .path(let path): path
                case .web(let url): url.absoluteString
                case .data(let data): "\(data.utf8.count)-\(data.suffix(64))"
                }
                return .picture(SessionPicture(id: "\(pictures)-\(place)", name: name, source: source))
            }
        }
    }
}
