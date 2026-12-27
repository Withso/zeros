import SwiftUI

/// The colours of what a command printed: a tick is green and a cross red, and what only says where or how many is grey,
/// so that the words you look for stand out.
nonisolated enum SessionOutputColors {
    enum Tone: Equatable, Sendable {
        case plain, quiet, good, bad

        var color: Color? {
            switch self {
            case .plain: nil
            case .quiet: Color("fg3")
            case .good: Color("green-text")
            case .bad: Color("red-text")
            }
        }
    }

    struct Part: Equatable, Sendable {
        var text: String
        let tone: Tone
    }

    static func color(_ text: String) -> AttributedString {
        var result = AttributedString()
        for part in parts(text) {
            var piece = AttributedString(part.text)
            if let color = part.tone.color { piece.foregroundColor = color }
            result.append(piece)
        }
        return result
    }

    /// The whole text in order, neighbours of one colour in one part.
    static func parts(_ text: String) -> [Part] {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        var result: [Part] = []
        for (index, line) in lines.enumerated() {
            let next = lines.indices.contains(index + 1) ? lines[index + 1] : nil
            for part in parts(line, next: next) + (next == nil ? [] : [Part(text: "\n", tone: .plain)]) where !part.text.isEmpty {
                if result.last?.tone == part.tone { result[result.count - 1].text += part.text } else { result.append(part) }
            }
        }
        return result
    }

    private static func parts(_ line: Substring, next: Substring?) -> [Part] {
        let start = line.firstIndex { !$0.isWhitespace } ?? line.endIndex
        let words = line[start...]
        guard let first = words.first else { return [Part(text: String(line), tone: .plain)] }
        if let mark = marks[first] {
            let rest = words.dropFirst(), counted = count(in: rest)
            return [Part(text: String(line[..<start]) + String(first), tone: mark),
                    Part(text: String(rest[..<counted]), tone: .plain), Part(text: String(rest[counted...]), tone: .quiet)]
        }
        if isAside(words) || isHead(line, over: next) { return [Part(text: String(line), tone: .quiet)] }
        let end = words.firstIndex(where: \.isWhitespace) ?? words.endIndex
        guard isPlace(words[..<end]) else { return [Part(text: String(line), tone: .plain)] }
        return [Part(text: String(line[..<end]), tone: .quiet), Part(text: String(line[end...]), tone: .plain)]
    }

    private static let marks: [Character: Tone] = ["✓": .good, "✔": .good, "✗": .bad, "✘": .bad, "✖": .bad]

    /// Where "39 passed" begins at a line's end, with the space before it.
    private static func count(in words: Substring) -> Substring.Index {
        var place = words.startIndex
        while let space = words[place...].firstIndex(where: \.isWhitespace) {
            guard let word = words[space...].firstIndex(where: { !$0.isWhitespace }) else { return words.endIndex }
            if isCount(words[word...]) { return space }
            place = word
        }
        return words.endIndex
    }

    /// "2 errors, 0 warnings", "3 files changed", "12 passed (3s)".
    private static func isCount(_ words: Substring) -> Bool {
        words.split(separator: ",").allSatisfy { part in
            let words = part.split(whereSeparator: \.isWhitespace)
            guard (2...3).contains(words.count), words[0].allSatisfy(\.isNumber) else { return false }
            return words[1].allSatisfy { $0.isLetter || "()+-".contains($0) }
        }
    }

    /// What goes on or came to an end: "Building…", "… shows a row", "exit 1", and a line that only counts.
    private static func isAside(_ words: Substring) -> Bool {
        if words.hasPrefix("…") || words.hasSuffix("…") || words.hasPrefix("...") || words.hasSuffix("...") { return true }
        if words.hasPrefix("exit "), words.split(separator: " ").last?.allSatisfy(\.isNumber) == true { return true }
        return isCount(words)
    }

    /// One word over lines that stand further in: "LaunchTests" over its tests, or a file over its errors.
    private static func isHead(_ line: Substring, over next: Substring?) -> Bool {
        guard let next, next.hasPrefix("  "), next.contains(where: { !$0.isWhitespace }) else { return false }
        return !line.contains(where: \.isWhitespace) && line.last?.isLetter == true
    }

    /// A line of a file: "ActivityLead.swift:58", "src/row.ts:12:3:". A name without a line is what you asked for, as in
    /// a list of files, and stays as it is.
    private static func isPlace(_ word: Substring) -> Bool {
        let parts = word.split(separator: ":")
        guard parts.count >= 2, parts[1].allSatisfy(\.isNumber), let dot = parts[0].lastIndex(of: "."),
              dot != parts[0].startIndex else { return false }
        let kind = parts[0][dot...].dropFirst()
        return kind.first?.isLetter == true && kind.count <= 8 && kind.allSatisfy { $0.isLetter || $0.isNumber }
    }
}
