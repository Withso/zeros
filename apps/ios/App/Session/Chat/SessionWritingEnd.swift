import Foundation

/// The end of a text that is still written. Its last marks wait for their partners, so `**`, `[` and `|` would stand
/// there for a moment and then go. They are left out, and the words after them already look as they will.
nonisolated enum SessionWritingEnd {
    static func tidied(_ blocks: [SessionBlock]) -> [SessionBlock] {
        guard let last = blocks.last else { return blocks }
        var blocks = blocks
        switch last {
        case .text(let text):
            let tidy = tidied(text)
            if tidy.characters.isEmpty { blocks.removeLast() } else { blocks[blocks.count - 1] = .text(tidy) }
        case .heading(let level, let text):
            blocks[blocks.count - 1] = .heading(level, tidied(text))
        case .quote(let inner):
            blocks[blocks.count - 1] = .quote(tidied(inner))
        case .list(var items):
            guard let item = items.last else { break }
            let begins = item.blocks.count == 1 && item.checked == nil && isBox(item.blocks[0])
            items[items.count - 1] = .init(marker: item.marker, checked: item.checked, depth: item.depth,
                                           blocks: begins ? [] : tidied(item.blocks))
            blocks[blocks.count - 1] = .list(items)
        case .table(var rows):
            guard let row = rows.last, let column = row.lastIndex(where: { !$0.characters.isEmpty }) else { break }
            rows[rows.count - 1][column] = tidied(row[column])
            blocks[blocks.count - 1] = .table(rows)
        case .code, .picture, .chart, .page, .divider: break
        }
        return blocks
    }

    /// The first marks of a task's box, as in `- [`.
    private static func isBox(_ block: SessionBlock) -> Bool {
        guard case .text(let text) = block else { return false }
        return ["[", "[ ", "[ ]", "[x", "[x]", "[X", "[X]"].contains(String(text.characters))
    }

    static func tidied(_ text: AttributedString) -> AttributedString {
        var text = text
        dropBeginning(&text)
        finishLink(&text)
        finishMarks(&text)
        return text
    }

    /// A last line that only begins something: a table's first rows, a heading's or a list's mark.
    private static func dropBeginning(_ text: inout AttributedString) {
        while true {
            let words = String(text.characters)
            let start = words.lastIndex(of: "\n").map { words.index(after: $0) } ?? words.startIndex
            let line = words[start...]
            let digits = line.prefix { $0.isASCII && $0.isNumber }
            let isMark = !line.isEmpty && line.allSatisfy { "-=*+#>~`_|".contains($0) }
                || !digits.isEmpty && [".", ")"].contains(line.dropFirst(digits.count))
            guard line.first == "|" || isMark else { return }
            let from = text.characters.index(text.startIndex, offsetBy: max(0, words.distance(from: words.startIndex, to: start) - 1))
            text.removeSubrange(from..<text.endIndex)
            if text.characters.isEmpty { return }
        }
    }

    /// A link or a picture without its end: `[name`, `[name](https://exa` or `![name](pa`.
    private static func finishLink(_ text: inout AttributedString) {
        guard let open = lastPlain("[", in: text) else { return }
        let after = text.characters.index(after: open)
        let isPicture = open > text.startIndex && text.characters[text.characters.index(before: open)] == "!"
        let rest = text.characters[after...]
        if let close = rest.firstIndex(of: "]") {
            let next = text.characters.index(after: close)
            guard next == text.endIndex || text.characters[next] == "(", !text.characters[next...].contains(")") else { return }
            text.removeSubrange(close..<text.endIndex)
        }
        if isPicture {
            text.removeSubrange(text.characters.index(before: open)..<text.endIndex)
        } else {
            text.removeSubrange(open..<text.characters.index(after: open))
        }
    }

    /// Bold, italic, struck out or code that has begun and not ended.
    private static func finishMarks(_ text: inout AttributedString) {
        let marks: [(String, InlinePresentationIntent)] = [("`", .code), ("**", .stronglyEmphasized), ("__", .stronglyEmphasized),
                                                          ("~~", .strikethrough), ("*", .emphasized), ("_", .emphasized)]
        for (mark, meaning) in marks {
            guard let range = opening(mark, in: text) else { continue }
            let start = range.lowerBound, end = range.upperBound
            var tail = AttributedString(text[end...])
            // `**bold*` reads as a star and italic words; it is about to be bold.
            let isHalfClosed = mark == "*" && !tail.runs.isEmpty && tail.runs.allSatisfy { intent(of: $0).contains(.emphasized) }
            for range in tail.runs.map(\.range) {
                var whole: InlinePresentationIntent = tail[range].inlinePresentationIntent ?? []
                if isHalfClosed { whole.remove(.emphasized) }
                whole.insert(isHalfClosed ? .stronglyEmphasized : meaning)
                tail[range].inlinePresentationIntent = whole
            }
            text.replaceSubrange(start..<text.endIndex, with: tail)
        }
    }

    /// The last place where a mark stands as a letter although it could begin something: before a word, and not inside one.
    private static func opening(_ mark: String, in text: AttributedString) -> Range<AttributedString.Index>? {
        guard let first = mark.first else { return nil }
        var end = text.endIndex
        while let last = lastPlain(first, in: text, before: end) {
            // All of the same marks in a row.
            var start = last
            while start > text.startIndex, text.characters[text.characters.index(before: start)] == first {
                start = text.characters.index(before: start)
            }
            let after = text.characters.index(after: last)
            let count = text.characters.distance(from: start, to: after)
            let before = start == text.startIndex ? nil : text.characters[text.characters.index(before: start)]
            let next = after == text.endIndex ? nil : text.characters[after]
            let begins = (before.map { $0.isWhitespace || $0.isPunctuation || $0.isSymbol } ?? true) && next?.isWhitespace != true
            if begins, count == mark.count || first == "`" { return start..<after }
            end = start
        }
        return nil
    }

    private static func lastPlain(_ character: Character, in text: AttributedString,
                                  before end: AttributedString.Index? = nil) -> AttributedString.Index? {
        var found: AttributedString.Index?
        for run in text[..<(end ?? text.endIndex)].runs where run.link == nil && !intent(of: run).contains(.code) {
            if let index = text.characters[run.range].lastIndex(of: character) { found = index }
        }
        return found
    }

    private static func intent(of run: AttributedString.Runs.Run) -> InlinePresentationIntent { run.inlinePresentationIntent ?? [] }
}
