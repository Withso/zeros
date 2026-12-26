import Foundation

// How each kind of code is read. The bytes are ASCII: 0x0A line break, 0x22 ", 0x23 #, 0x24 $, 0x2D -, 0x2E ., 0x3A :.

nonisolated extension SessionCodeReader {
    /// Swift, TypeScript, Python and others: words, strings and comments.
    mutating func read(_ language: SessionCodeLanguage.Words) {
        let quotes = Array(language.quotes.utf8)
        var nameFollows = false
        var inCase = false
        while !isAtEnd {
            let start = at, byte = bytes[at]
            if Self.isWord(byte) {
                skipWord()
                guard !Self.isDigit(byte) else { continue }
                let word = text(start..<at), role = role(of: word, start..<at, in: language)
                if role == .keyword {
                    mark(start..<at, .keyword)
                    if word == "case" { inCase = true }
                } else if nameFollows {
                    mark(start..<at, .type)
                }
                nameFollows = role == .keyword && language.declares.contains(word)
            } else if language.comments.contains(where: has) {
                skipLine()
                mark(start..<at, .comment)
            } else if language.hasBlockComments, has("/*") {
                at += 2
                skip(past: "*/")
                mark(start..<at, .comment)
            } else if quotes.contains(byte), !(language.isRust && byte == 0x27) {
                let quote = String(UnicodeScalar(byte))
                let triple = String(repeating: quote, count: 3)
                let isTriple = language.hasTripleQuotes && has(triple)
                skipString(isTriple ? triple : quote, overLines: isTriple || quote == "`")
                mark(start..<at, language.hasKeys && next(from: at) == 0x3A ? .type : .string)
            } else if language.isSwift, byte == 0x23, Self.isWord(peek(1)) {
                at += 1
                skipWord()
                mark(start..<at, .keyword)
            } else if language.isSwift, byte == 0x2E, !inCase, namesCase(at) {
                at += 1
                let name = at
                skipWord()
                mark(name..<at, .type)
            } else {
                if byte == 0x0A || byte == 0x3A { inCase = false }
                if byte != 0x20 { nameFollows = false }
                at += 1
            }
        }
    }

    private func role(of word: String, _ range: Range<Int>, in language: SessionCodeLanguage.Words) -> SessionCodeColors.Role? {
        // `row.type` and `row.in` are members.
        if range.lowerBound > 0, bytes[range.lowerBound - 1] == 0x2E,
           range.lowerBound < 2 || bytes[range.lowerBound - 2] != 0x2E { return nil }
        let word = language.ignoresCase ? word.lowercased() : word
        if language.soft.contains(word) {
            let next = next(from: range.upperBound)
            return Self.isWord(next) || next == 0x7B || next == 0x2A || next == 0x22 || next == 0x27 ? .keyword : nil
        }
        guard language.keywords.contains(word) else { return nil }
        let isLabel = language.hasLabels && range.upperBound < bytes.count && bytes[range.upperBound] == 0x3A
        return isLabel && !["default", "true", "false", "nil", "null"].contains(word) ? nil : .keyword
    }

    /// Whether the dot at `index` begins a case's name, as in `style: .stream`. A call on a line of its own, such as
    /// `.padding()`, isn't one.
    private func namesCase(_ index: Int) -> Bool {
        guard index + 1 < bytes.count, (0x61...0x7A).contains(bytes[index + 1]) else { return false }
        var before = index - 1
        while before >= 0, Self.isSpace(bytes[before]) { before -= 1 }
        guard before >= 0 else { return false }
        // After `:`, `=`, `(`, `[`, `,` and `?` with a space.
        return [0x3A, 0x3D, 0x28, 0x5B, 0x2C].contains(bytes[before]) || (bytes[before] == 0x3F && before < index - 1)
    }

    /// A command as the frames draw it: the program orange, its options grey.
    mutating func readShell() {
        var programFollows = true
        while !isAtEnd {
            let start = at, byte = bytes[at]
            switch byte {
            case 0x20, 0x09: at += 1
            case 0x0A, 0x3B, 0x7C, 0x26, 0x28, 0x60: // a new line ; | & ( `
                programFollows = true
                at += 1
            case 0x5C: at = min(at + 2, bytes.count) // a line that goes on, or a quoted character
            case 0x22, 0x27: // " '
                skipString(String(UnicodeScalar(byte)), overLines: true)
                mark(start..<at, .string)
                programFollows = false
            case 0x23 where start == 0 || Self.isSpace(bytes[start - 1]) || bytes[start - 1] == 0x0A: // #
                skipLine()
                mark(start..<at, .comment)
            case 0x29, 0x3C, 0x3E: at += 1 // ) < >
            default: programFollows = readShellWord(isProgram: programFollows)
            }
        }
    }

    /// Reads one word, and says whether a program comes next.
    private mutating func readShellWord(isProgram: Bool) -> Bool {
        let start = at, stops = Array(" \t\n;|&()<>\"'`\\".utf8)
        while !isAtEnd, !stops.contains(bytes[at]) {
            // $( … ) begins a command of its own.
            if bytes[at] == 0x24, peek(1) == 0x28 { at += 1; return true }
            at += 1
        }
        let word = text(start..<at)
        guard isProgram else {
            if word.hasPrefix("-") { mark(start..<at, .option) }
            return false
        }
        switch word {
        case "$", "%": // the prompt
            mark(start..<at, .option)
            return true
        case "if", "then", "else", "elif", "do", "while", "until", "!", "{":
            mark(start..<at, .keyword)
            return true
        case "fi", "done", "esac", "for", "case", "function", "export", "in", "}":
            mark(start..<at, .keyword)
            return false
        default:
            // NAME=value stands before the program.
            if let equals = word.firstIndex(of: "="), word[..<equals].allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" }) { return true }
            mark(start..<at, .program)
            return ["sudo", "env", "time", "exec", "command", "nohup", "xargs"].contains(word)
        }
    }

    /// HTML and XML: tags violet, their attributes yellow.
    mutating func readMarkup() {
        while !isAtEnd {
            let start = at
            if has("<!--") {
                skip(past: "-->")
                mark(start..<at, .comment)
            } else if bytes[at] == 0x3C, Self.isWord(peek(1)) || [0x2F, 0x21, 0x3F].contains(peek(1)) {
                readTag()
            } else {
                at += 1
            }
        }
    }

    private mutating func readTag() {
        func isName(_ byte: UInt8) -> Bool { Self.isWord(byte) || [0x2D, 0x3A, 0x2E, 0x40].contains(byte) }
        at += Self.isWord(peek(1)) ? 1 : 2
        let name = at
        while !isAtEnd, isName(bytes[at]) { at += 1 }
        mark(name..<at, .keyword)
        while !isAtEnd, bytes[at] != 0x3E {
            let start = at, byte = bytes[at]
            if byte == 0x22 || byte == 0x27 {
                skipString(String(UnicodeScalar(byte)), overLines: true)
                mark(start..<at, .string)
            } else if isName(byte) {
                while !isAtEnd, isName(bytes[at]) { at += 1 }
                mark(start..<at, .type)
            } else {
                at += 1
            }
        }
    }

    /// CSS: what stands before a `{` is a selector, or a rule such as `@media`.
    mutating func readStyles() {
        var start = 0
        while !isAtEnd {
            let byte = bytes[at]
            if has("/*") {
                let comment = at
                at += 2
                skip(past: "*/")
                mark(comment..<at, .comment)
                start = at
            } else if byte == 0x22 || byte == 0x27 {
                let string = at
                skipString(String(UnicodeScalar(byte)), overLines: false)
                mark(string..<at, .string)
                start = at
            } else if byte == 0x7B || byte == 0x3B || byte == 0x7D { // { ; }
                while start < at, bytes[start] <= 0x20 { start += 1 }
                if start < at, bytes[start] == 0x40 { // @
                    let end = bytes[start..<at].firstIndex(of: 0x20) ?? at
                    mark(start..<end, .keyword)
                } else if byte == 0x7B {
                    mark(start..<at, .type)
                }
                at += 1
                start = at
            } else {
                at += 1
            }
        }
    }

    mutating func readYAML() {
        let constants: Set<String> = ["true", "false", "null", "yes", "no", "on", "off"]
        while !isAtEnd {
            skipSpaces()
            while peek() == 0x2D, Self.isSpace(peek(1)) { at += 2; skipSpaces() }
            let start = at
            while !isAtEnd, Self.isWord(bytes[at]) || [0x2D, 0x2E, 0x2F, 0x40].contains(bytes[at]) { at += 1 }
            if at > start, peek() == 0x3A, peek(1) <= 0x20 {
                mark(start..<at, .type)
                at += 1
                skipSpaces()
            } else {
                at = start
            }
            readYAMLValue(constants)
            at += 1
        }
        at = bytes.count
    }

    private mutating func readYAMLValue(_ constants: Set<String>) {
        let value = at
        while !isAtEnd, bytes[at] != 0x0A {
            let start = at, byte = bytes[at]
            if byte == 0x23, start == 0 || bytes[start - 1] <= 0x20 {
                skipLine()
                mark(start..<at, .comment)
            } else if byte == 0x22 || byte == 0x27, start == value || !Self.isWord(bytes[start - 1]) {
                skipString(String(UnicodeScalar(byte)), overLines: false)
                mark(start..<at, .string)
            } else if Self.isWord(byte) {
                skipWord()
                if start == value, [0, 0x0A, 0x0D, 0x23].contains(next(from: at)), constants.contains(text(start..<at)) { mark(start..<at, .keyword) }
            } else {
                at += 1
            }
        }
    }

    mutating func readDiff() {
        while !isAtEnd {
            let start = at
            skipLine()
            let line = text(start..<min(at, start + 6))
            if line.hasPrefix("+++") || line.hasPrefix("---") || line.hasPrefix("diff ") || line.hasPrefix("index ") {
                mark(start..<at, .comment)
            } else if line.hasPrefix("+") {
                mark(start..<at, .added)
            } else if line.hasPrefix("-") {
                mark(start..<at, .removed)
            } else if line.hasPrefix("@@") {
                mark(start..<at, .keyword)
            }
            at += 1
        }
    }

    mutating func readMarkdown() {
        var isCode = false
        while !isAtEnd {
            skipSpaces()
            let start = at
            if has("```") || has("~~~") {
                isCode.toggle()
                skipLine()
                mark(start..<at, .comment)
            } else if !isCode, peek() == 0x23 || peek() == 0x3E { // # >
                let role: SessionCodeColors.Role = peek() == 0x23 ? .keyword : .comment
                skipLine()
                mark(start..<at, role)
            } else {
                while !isAtEnd, bytes[at] != 0x0A {
                    let tick = at
                    if !isCode, bytes[at] == 0x60 {
                        skipString("`", overLines: false)
                        mark(tick..<at, .type)
                    } else {
                        at += 1
                    }
                }
            }
            at += 1
        }
        at = bytes.count
    }
}
