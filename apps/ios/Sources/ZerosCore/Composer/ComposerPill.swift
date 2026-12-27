import Foundation

/// What you name inside a sentence: a file or folder of the repository, a command, a skill or a pull request. It
/// stands as a small pill between your words, and the agent reads `sent` in its place.
public struct ComposerPill: Codable, Sendable, Hashable {
    public enum Kind: String, Codable, Sendable { case file, folder, command, skill, pullRequest }

    public let kind: Kind
    /// A file's or folder's path from the repository's root, without a slash at its end; a command's or skill's name
    /// without the slash; a pull request's number.
    public let value: String

    public init(kind: Kind, value: String) {
        self.kind = kind
        self.value = value
    }

    /// What the pill shows: "ActivityLead.swift", "Design/", "/review", "zeros-ui", "#1598".
    public var label: String {
        switch kind {
        case .file: Self.lastPart(value)
        case .folder: Self.lastPart(value) + "/"
        case .command: "/" + value
        case .skill: value
        case .pullRequest: "#" + value
        }
    }

    /// What the agent reads, as the Mac writes it: a path in backticks, a folder with a slash at its end.
    public var sent: String {
        switch kind {
        case .file: "`" + value + "`"
        case .folder: "`" + value + "/`"
        case .command, .skill: "/" + value
        case .pullRequest: "#" + value
        }
    }

    /// What another app gets when the words are pasted there.
    public var copied: String {
        switch kind {
        case .file: value
        case .folder: value + "/"
        case .command, .skill: "/" + value
        case .pullRequest: "#" + value
        }
    }

    private static func lastPart(_ path: String) -> String { path.split(separator: "/").last.map(String.init) ?? path }
}

/// The words of a message with the pills between them. `string` holds one `ComposerText.mark` for each pill, in the
/// order of `pills`, which is also how a text view holds its attachments.
public struct ComposerText: Codable, Sendable, Equatable {
    public static let mark: Character = "\u{FFFC}"
    /// The words are read scalar by scalar: an accent or vowel sign written right behind a pill would otherwise make
    /// one character with its mark, and the pill would be gone.
    static let markScalar: Unicode.Scalar = "\u{FFFC}"

    public private(set) var string: String
    public private(set) var pills: [ComposerPill]

    /// Marks without a pill are dropped, and pills without a mark too.
    public init(_ string: String = "", pills: [ComposerPill] = []) {
        var left = pills[...]
        var kept: [ComposerPill] = []
        self.string = String(string.unicodeScalars.filter { scalar in
            guard scalar == Self.markScalar else { return true }
            guard let pill = left.popFirst() else { return false }
            kept.append(pill)
            return true
        })
        self.pills = kept
    }

    /// From words and pills in order. A mark inside the words stands for nothing and is dropped.
    public init(_ parts: [Part]) {
        var string = String.UnicodeScalarView()
        var pills: [ComposerPill] = []
        for part in parts {
            switch part {
            case .words(let words): string.append(contentsOf: words.unicodeScalars.filter { $0 != Self.markScalar })
            case .pill(let pill):
                string.append(Self.markScalar)
                pills.append(pill)
            }
        }
        self.string = String(string)
        self.pills = pills
    }

    public enum Part: Sendable, Equatable { case words(String), pill(ComposerPill) }

    /// The words and pills in order.
    public var parts: [Part] {
        var parts: [Part] = []
        var words = String.UnicodeScalarView()
        var left = pills[...]
        for scalar in string.unicodeScalars {
            guard scalar == Self.markScalar, let pill = left.popFirst() else {
                words.append(scalar)
                continue
            }
            if !words.isEmpty { parts.append(.words(String(words))) }
            words.removeAll()
            parts.append(.pill(pill))
        }
        if !words.isEmpty { parts.append(.words(String(words))) }
        return parts
    }

    /// Nothing but spaces and line breaks, and no pill.
    public var isBlank: Bool { pills.isEmpty && !string.contains { !$0.isWhitespace } }

    /// What stands behind `sent`, which is the beginning of these words. Nil when that was changed.
    public func behind(_ sent: ComposerText) -> ComposerText? {
        let own = string.unicodeScalars, gone = sent.string.unicodeScalars
        guard own.starts(with: gone), pills.starts(with: sent.pills) else { return nil }
        return ComposerText(String(String.UnicodeScalarView(own.dropFirst(gone.count))), pills: Array(pills.dropFirst(sent.pills.count)))
    }

    /// What the agent reads.
    public var sent: String { written(\.sent) }
    /// What another app gets.
    public var copied: String { written(\.copied) }

    private func written(_ pill: (ComposerPill) -> String) -> String {
        parts.map { part in
            switch part {
            case .words(let words): words
            case .pill(let named): pill(named)
            }
        }.joined()
    }
}
