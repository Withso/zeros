import Foundation

/// What a command printed, as plain words with the few colours of the frames: green ticks, red crosses, grey paths. The
/// terminal's own colours are left out.
nonisolated struct SessionTaskText: Equatable, Sendable {
    enum Tone: Equatable, Sendable { case plain, quiet, good, bad }
    struct Piece: Equatable, Sendable {
        let text: String
        let tone: Tone
    }

    var lines: [[Piece]] = []

    init() {}

    init(_ output: String) {
        var plain = Self.plain(output).split(separator: "\n", omittingEmptySubsequences: false)
        while plain.last?.allSatisfy(\.isWhitespace) == true { plain.removeLast() }
        lines = plain.map(Self.pieces)
    }

    /// Without colours and cursor movement, and with a line that was drawn over again (a progress bar) as it was drawn
    /// last, as the Mac's `plainOutput` does it.
    static func plain(_ output: String) -> String {
        let stripped = output.replacing(#/\u{1b}\[[0-?]*[ -\/]*[@-~]|\u{1b}\][^\u{07}\u{1b}]*(?:\u{07}|\u{1b}\\)|\u{1b}[@-Z\\-_]/#, with: "")
        // A return with a line feed is one character to Swift, and only a line's end.
        return stripped.replacing("\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false).map { line in
            String(line.split(separator: "\r").last ?? "")
        }.joined(separator: "\n")
    }

    private static let good: Set<Character> = ["✓", "✔", "√"]
    private static let bad: Set<Character> = ["✗", "✘", "✕", "×"]

    private static func pieces(_ line: Substring) -> [Piece] {
        let words = line.drop(while: \.isWhitespace)
        guard let first = words.first else { return [] }
        let space = String(line[..<words.startIndex]), rest = String(words.dropFirst())
        if good.contains(first) || bad.contains(first), words.count > 1 {
            return [Piece(text: space + String(first), tone: good.contains(first) ? .good : .bad), Piece(text: rest, tone: .plain)]
        }
        let quiet = first == "…" || isPath(words)
        return [Piece(text: String(line), tone: quiet ? .quiet : .plain)]
    }

    /// Nothing but a path, such as `packages/protocol`: the head of what follows.
    private static func isPath(_ words: Substring) -> Bool {
        let word = words.trimmingCharacters(in: .whitespaces)
        guard word.contains("/"), word.count <= 200, !word.contains("://") else { return false }
        return word.allSatisfy { $0.isLetter || $0.isNumber || "/._-@+~".contains($0) }
    }
}
