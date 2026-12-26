import SwiftUI

/// Colours for code: in the chat's code boxes, in the sheet of steps and on the page of a file. A small reader of its
/// own, since Apple has none. It knows words, strings and comments, not grammar.
nonisolated enum SessionCodeColors {
    enum Role: Equatable, Sendable {
        case keyword, type, string, comment, program, option, added, removed

        var color: Color {
            switch self {
            case .keyword: Color("violet-text")
            case .type: Color("yellow-text")
            case .string, .added: Color("green-text")
            case .comment, .option: Color("fg3")
            case .program: Color("orange-text")
            case .removed: Color("red-text")
            }
        }
    }

    /// A stretch of the code's UTF-8 with one colour. What no piece covers keeps the colour of the text around it.
    struct Piece: Equatable, Sendable {
        let range: Range<Int>
        let role: Role
    }

    /// Code longer than this stays plain: reading it would take too long, and nobody reads all of it.
    static let limit = 200_000

    /// The code with its colours and no font. `language` is a fence's word or a file's ending, such as `swift`, `tsx` or
    /// `bash`; one it doesn't know stays plain. Fast for a few hundred lines; call it away from the main thread for more.
    static func color(_ code: String, language: String?) -> AttributedString {
        let bytes = Array(code.utf8)
        let pieces = pieces(bytes, language: language)
        guard !pieces.isEmpty else { return AttributedString(code) }
        var text = AttributedString()
        var end = 0
        func add(_ range: Range<Int>, _ color: Color?) {
            guard !range.isEmpty else { return }
            var part = AttributedString(String(decoding: bytes[range], as: UTF8.self))
            if let color { part.foregroundColor = color }
            text.append(part)
        }
        for piece in pieces {
            add(end..<piece.range.lowerBound, nil)
            add(piece.range, piece.role.color)
            end = piece.range.upperBound
        }
        add(end..<bytes.count, nil)
        return text
    }

    static func pieces(_ bytes: [UInt8], language: String?) -> [Piece] {
        guard bytes.count <= limit, let language = SessionCodeLanguage(named: language) else { return [] }
        var reader = SessionCodeReader(bytes)
        switch language {
        case .words(let words): reader.read(words)
        case .shell: reader.readShell()
        case .markup: reader.readMarkup()
        case .styles: reader.readStyles()
        case .yaml: reader.readYAML()
        case .diff: reader.readDiff()
        case .markdown: reader.readMarkdown()
        }
        return reader.pieces
    }
}

/// Goes through code once, byte by byte, and collects its coloured pieces in order.
nonisolated struct SessionCodeReader {
    let bytes: [UInt8]
    var at = 0
    private(set) var pieces: [SessionCodeColors.Piece] = []

    init(_ bytes: [UInt8]) { self.bytes = bytes }

    var isAtEnd: Bool { at >= bytes.count }
    /// The byte `offset` places on, or 0 past either end.
    func peek(_ offset: Int = 0) -> UInt8 { bytes.indices.contains(at + offset) ? bytes[at + offset] : 0 }

    func has(_ word: String) -> Bool {
        let word = word.utf8
        return at + word.count <= bytes.count && bytes[at..<at + word.count].elementsEqual(word)
    }

    /// Letters, digits, `_`, `$` and everything outside ASCII.
    static func isWord(_ byte: UInt8) -> Bool {
        (0x61...0x7A).contains(byte) || (0x41...0x5A).contains(byte) || isDigit(byte) || byte == 0x5F || byte == 0x24 || byte >= 0x80
    }
    static func isDigit(_ byte: UInt8) -> Bool { (0x30...0x39).contains(byte) }
    static func isSpace(_ byte: UInt8) -> Bool { byte == 0x20 || byte == 0x09 }

    mutating func mark(_ range: Range<Int>, _ role: SessionCodeColors.Role) {
        guard !range.isEmpty else { return }
        pieces.append(.init(range: range, role: role))
    }

    mutating func skipSpaces() { while Self.isSpace(peek()) { at += 1 } }

    /// Up to the end of the line, before its break.
    mutating func skipLine() { while !isAtEnd, bytes[at] != 0x0A { at += 1 } }

    mutating func skipWord() { while !isAtEnd, Self.isWord(bytes[at]) { at += 1 } }

    /// Past the next `end`, or to the end of the code.
    mutating func skip(past end: String) {
        while !isAtEnd {
            if has(end) { at += end.utf8.count; return }
            at += 1
        }
    }

    /// Past a string that begins here. One in single quotes ends with its line at the latest, so that an apostrophe in a
    /// text doesn't colour everything after it.
    mutating func skipString(_ quote: String, overLines: Bool) {
        at += quote.utf8.count
        while !isAtEnd {
            if has(quote) { at += quote.utf8.count; return }
            if bytes[at] == 0x0A, !overLines { return }
            at += bytes[at] == 0x5C ? 2 : 1
        }
        at = min(at, bytes.count)
    }

    func text(_ range: Range<Int>) -> String { String(decoding: bytes[range], as: UTF8.self) }

    /// The next byte on this line that isn't a space, from `index` on.
    func next(from index: Int) -> UInt8 {
        var index = index
        while index < bytes.count, Self.isSpace(bytes[index]) { index += 1 }
        return index < bytes.count ? bytes[index] : 0
    }
}
