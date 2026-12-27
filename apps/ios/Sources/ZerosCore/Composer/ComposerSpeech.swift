import Foundation

/// What you say, at the cursor of a message you had begun: the words before it, the spoken ones with the spaces and
/// the first letter that fit there, and the words behind it.
public struct ComposerSpeech: Sendable, Equatable {
    public let before: ComposerText
    /// The spoken words that won't change any more, then the guess at the last ones.
    public let settled: String
    public let volatile: String
    public let after: ComposerText
    /// The whole message, with the cursor behind the spoken words.
    public let edit: ComposerText.Edit

    public init(_ settled: String, volatile: String = "", in text: ComposerText, at selection: NSRange) {
        var words = [settled, volatile].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        // Until you say something, what is selected stays.
        let place = words == ["", ""] ? NSRange(location: selection.location, length: 0) : selection
        let end = NSRange(location: place.location + place.length, length: text.string.utf16.count)
        before = text[NSRange(location: 0, length: place.location)]
        after = text[end]

        if let first = words.firstIndex(where: { !$0.isEmpty }), let last = words.lastIndex(where: { !$0.isEmpty }) {
            if Self.goesOn(before.string) { words[first] = Self.lowercased(words[first]) }
            if Self.goesOn(into: after.string), words[last].hasSuffix(".") { words[last].removeLast() }
            if let mark = before.string.last, !mark.isWhitespace, !Self.openings.contains(mark) {
                words[first] = " " + words[first]
            }
            if first != last { words[last] = " " + words[last] }
            if let mark = after.string.first, !mark.isWhitespace, !Self.closings.contains(mark) { words[last] += " " }
        }
        self.settled = words[0]
        self.volatile = words[1]
        edit = text.replacing(place, with: ComposerText([.words(words[0] + words[1])]))
    }

    private static let openings: Set<Character> = ["(", "[", "{", "\"", "'", "\u{201C}", "\u{2018}", "/"]
    private static let closings: Set<Character> = [
        ".", ",", ";", ":", "!", "?", "\u{2026}", ")", "]", "}", "\"", "'", "\u{201D}", "\u{2019}", "/",
    ]
    private static let endings: Set<Character> = [".", "!", "?", "\u{2026}", "\u{3002}"]

    /// A sentence is under way at the end of these words, so what follows doesn't begin with a capital.
    private static func goesOn(_ words: String) -> Bool {
        let last = words.last { $0.isNewline || !$0.isWhitespace && !")]\"'\u{201D}\u{2019}".contains($0) }
        return last.map { !$0.isNewline && !endings.contains($0) } ?? false
    }

    /// The sentence goes on in the words behind the cursor, so the full stop that ends every dictation is too much.
    private static func goesOn(into words: String) -> Bool {
        words.first { !$0.isWhitespace || $0.isNewline }.map { $0.isLowercase || closings.contains($0) } ?? false
    }

    /// Dictation begins with a capital, as a sentence does. "I" and names such as "PR" and "GitHub" keep theirs; a
    /// name with no other capital can't be told from a word.
    private static func lowercased(_ words: String) -> String {
        let word = words.prefix { $0.isLetter || $0.isNumber }
        guard word != "I", !word.dropFirst().contains(where: { $0.isUppercase || $0.isNumber }) else { return words }
        return words.prefix(1).lowercased() + words.dropFirst()
    }
}
