import Foundation

/// What the field asks of its words while you write. Places are counted as a text view counts them, in UTF-16 units,
/// and a pill is one. A place past the end is the end.
extension ComposerText {
    /// The words after a change, and where the cursor stands in them.
    public struct Edit: Sendable, Equatable {
        public let text: ComposerText
        public let cursor: Int

        public init(text: ComposerText, cursor: Int) {
            self.text = text
            self.cursor = cursor
        }
    }

    /// What you are typing at the cursor to name something: "@puz", "/co" or "#16".
    public struct Mention: Sendable, Equatable {
        /// The list it opens.
        public enum List: Sendable { case files, commands, pullRequests }

        public let list: List
        /// What the list is searched for: the letters behind the sign. Empty right after the sign.
        public let query: String
        /// From the sign to the cursor. A pill takes this place.
        public let range: NSRange

        public init(list: List, query: String, range: NSRange) {
            self.list = list
            self.query = query
            self.range = range
        }
    }

    /// The mention that ends at the cursor, by the Mac's rules: it begins a word, anywhere in the message, and "@" may
    /// also stand behind an opening bracket or quote. So an e-mail address, "and/or" and a path open nothing. A space
    /// ends it, also for "@", where the Mac reads on for a name with spaces.
    public func mention(at cursor: Int) -> Mention? {
        let end = bounds(NSRange(location: cursor, length: 0)).lowerBound
        let written = string.unicodeScalars[..<end]
        let start = written.lastIndex { $0 == Self.markScalar || $0.properties.isWhitespace }.map(written.index(after:))
        let word = written[(start ?? written.startIndex)...]
        guard let sign = word.first else { return nil }
        func mention(_ list: Mention.List, from place: String.Index) -> Mention {
            Mention(list: list, query: String(word[word.index(after: place)...]),
                    range: NSRange(place..<end, in: string))
        }
        switch sign {
        case "/": return word.dropFirst().contains("/") ? nil : mention(.commands, from: word.startIndex)
        case "#":
            let query = word.dropFirst()
            guard !query.contains("#"), query.first.map(CharacterSet.alphanumerics.contains) ?? true else { return nil }
            return mention(.pullRequests, from: word.startIndex)
        default:
            // Only the first one counts: "@node_modules/@types" is one path.
            guard let place = word.firstIndex(of: "@"),
                  place == word.startIndex || Self.openings.contains(word[word.index(before: place)])
            else { return nil }
            return mention(.files, from: place)
        }
    }

    private static let openings: Set<Unicode.Scalar> = ["(", "[", "{", "\"", "'", "\u{201C}", "\u{2018}"]

    /// Puts other words and pills in place of a range.
    public func replacing(_ range: NSRange, with new: ComposerText) -> Edit {
        let bounds = bounds(range)
        let before = self[string.startIndex..<bounds.lowerBound], after = self[bounds.upperBound..<string.endIndex]
        return Edit(text: ComposerText(before.string + new.string + after.string,
                                       pills: before.pills + new.pills + after.pills),
                    cursor: before.string.utf16.count + new.string.utf16.count)
    }

    /// Puts a pill in place of what was typed to name it, and the cursor behind the one space that follows it. A space
    /// that is there already is that space.
    public func replacing(_ range: NSRange, with pill: ComposerPill) -> Edit {
        let bounds = bounds(range)
        let end = string.unicodeScalars[bounds.upperBound...].first == " "
            ? string.unicodeScalars.index(after: bounds.upperBound) : bounds.upperBound
        return replacing(NSRange(bounds.lowerBound..<end, in: string), with: ComposerText([.pill(pill), .words(" ")]))
    }

    /// The pill that a tap on delete selects first, so the next tap takes it: the one right before the cursor. Nil when
    /// no pill stands there, or when something is selected already.
    public func pillToSelect(deletingAt selection: NSRange) -> NSRange? {
        guard selection.length == 0 else { return nil }
        let cursor = bounds(selection).lowerBound
        guard string.unicodeScalars[..<cursor].last == Self.markScalar else { return nil }
        return NSRange(string.unicodeScalars.index(before: cursor)..<cursor, in: string)
    }

    /// What goes with a pill that is taken away: of two spaces around it the one behind it, so that one is left.
    public func rangeToRemove(pillAt place: Int) -> NSRange {
        let pill = bounds(NSRange(location: place, length: 1)), scalars = string.unicodeScalars
        guard scalars[..<pill.lowerBound].last == " ", scalars[pill.upperBound...].first == " " else {
            return NSRange(pill, in: string)
        }
        return NSRange(pill.lowerBound..<scalars.index(after: pill.upperBound), in: string)
    }

    /// A piece of the message with the pills in it.
    public subscript(range: NSRange) -> ComposerText { self[bounds(range)] }

    private subscript(range: Range<String.Index>) -> ComposerText {
        let earlier = string.unicodeScalars[..<range.lowerBound].count { $0 == Self.markScalar }
        return ComposerText(String(string.unicodeScalars[range]), pills: Array(pills.dropFirst(earlier)))
    }

    /// The range in the string, inside it and never in the middle of an emoji's two units.
    private func bounds(_ range: NSRange) -> Range<String.Index> {
        let units = string.utf16
        let start = min(max(range.location, 0), units.count)
        let end = start + min(max(range.length, 0), units.count - start)
        func place(_ offset: Int) -> String.Index {
            let index = units.index(units.startIndex, offsetBy: offset)
            return string.unicodeScalars.index(index, offsetBy: 0)
        }
        return place(start)..<place(end)
    }
}

/// Copying and pasting. Another app gets plain words; this one also gets the pills between them.
extension ComposerText {
    /// The clipboard's name for words with their pills, next to the plain text.
    public static let clipType = "build.zeros.ios.composer-text"

    private struct Clip: Codable {
        static let version = 1
        /// Any app can leave a clip here. A larger one is read as plain words, as on the Mac.
        static let maxBytes = 2_000_000

        var version = Self.version
        let workspace: String
        let text: ComposerText
    }

    /// What copying a range puts on the clipboard. `workspace`: the one these words are for, because a file's path
    /// means nothing in another.
    public func copied(_ range: NSRange, workspace: String) -> (plain: String, clip: Data?) {
        let piece = self[range]
        return (piece.copied, try? JSONEncoder().encode(Clip(workspace: workspace, text: piece)))
    }

    public enum Pasted: Sendable, Equatable {
        case words(ComposerText)
        /// More than the field takes: it goes along as a text file, just as it was copied.
        case file(String)
    }

    /// What a paste puts into the message. Words copied from this app stay words, however many; in another workspace
    /// their pills become words too.
    public static func pasted(_ plain: String, clip: Data? = nil, workspace: String) -> Pasted {
        if let clip, clip.count <= Clip.maxBytes, let read = try? JSONDecoder().decode(Clip.self, from: clip),
           read.version == Clip.version, read.text.pills.allSatisfy(\.wellFormed) {
            let text = ComposerText(read.text.string, pills: read.text.pills)
            return .words(read.workspace == workspace ? text : ComposerText(text.copied))
        }
        let fits = plain.unicodeScalars.dropFirst(AttachmentPolicy.maxPastedCharacters).isEmpty
        return fits ? .words(ComposerText(plain)) : .file(plain)
    }
}

private extension ComposerPill {
    /// Whether a pill off the clipboard can be one: nothing in it that the agent would read and the pill wouldn't show.
    var wellFormed: Bool {
        guard !value.isEmpty, value.utf16.count <= 2048,
              !value.unicodeScalars.contains(where: {
                  $0 == "`" || $0 == ComposerText.markScalar || CharacterSet.controlCharacters.contains($0)
              }) else { return false }
        return switch kind {
        case .file, .folder: true
        case .command, .skill: !value.contains { $0.isWhitespace }
        case .pullRequest: value.utf8.allSatisfy { (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) }
        }
    }
}
