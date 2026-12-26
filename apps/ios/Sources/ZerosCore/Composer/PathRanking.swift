import Foundation

/// A file or folder of the repository, by its path from the root: "/" between names and none at the end.
public struct WorkspacePath: Sendable, Hashable {
    public enum Kind: Sendable { case file, folder }

    public let path: String
    public let kind: Kind

    public init(_ path: String, kind: Kind = .file) {
        self.path = path
        self.kind = kind
    }
}

/// A row of the "@" list.
public struct PathMention: Sendable, Equatable, Identifiable {
    public let entry: WorkspacePath
    /// Where the letters that match lie in `entry.path`, counted in UTF-16 as a text view counts.
    public let matches: [Int]

    public var id: String { (entry.kind == .folder ? "folder:" : "file:") + entry.path }
    /// What choosing the row puts between your words. Its label is the row's name: "mentions.ts", "docs/".
    public var pill: ComposerPill { ComposerPill(kind: entry.kind == .folder ? .folder : .file, value: entry.path) }
    /// The folder it lies in, for the row's second half: "src/features/agent". Nil at the root.
    public var folder: String? { entry.path.utf16.lastIndex(of: slash).map { String(entry.path[..<$0]) } }

    /// The matching letters of the name alone, counted from the name's start.
    public var nameMatches: [Int] {
        let start = folder.map { $0.utf16.count + 1 } ?? 0
        return matches.filter { $0 >= start }.map { $0 - start }
    }

    public var folderMatches: [Int] { matches.filter { $0 < (folder?.utf16.count ?? 0) } }
}

/// How the "@" list finds and orders files, the same as on the Mac (workspace-paths.ts, mentions.ts), so the same words
/// find the same file on both. Everything counts UTF-16 units, as JavaScript does.
public enum PathRanking {
    /// How many files and folders the list shows.
    public static let rows = 8

    /// The words typed, as they are compared: no spaces around them, lower case, and no leading "./".
    public static func normalized(_ query: String) -> String {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return query.hasPrefix("./") ? String(query.dropFirst(2)) : query
    }

    /// Every file once, then every folder on the way to one. Files come first because a bare "@" shows the first rows
    /// it is given. A path with a "/" at its end is a folder that may be empty.
    public static func entries(files: [String]) -> [WorkspacePath] {
        var seen = Set<WorkspacePath>()
        var found: [WorkspacePath] = [], folders: [WorkspacePath] = []
        for file in files where !file.isEmpty {
            if !file.hasSuffix("/"), seen.insert(WorkspacePath(file)).inserted { found.append(WorkspacePath(file)) }
            for index in file.utf16.indices where file.utf16[index] == slash {
                let folder = WorkspacePath(String(file[..<index]), kind: .folder)
                if seen.insert(folder).inserted { folders.append(folder) }
            }
        }
        return found + folders
    }

    /// The best rows for the words typed, best first. Without words, the first files of the list.
    public static func mentions(_ entries: [WorkspacePath], query: String, limit: Int = rows) -> [PathMention] {
        let query = Array(normalized(query).utf16)
        var scored: [Ranked] = []
        for entry in entries {
            guard let score = score(query, Folded(entry.path), entry.kind, fuzzy: true) else { continue }
            scored.append(Ranked(entry, score: score))
            if query.isEmpty, scored.count >= limit * 3 { break }
        }
        return scored.sorted().prefix(limit).map { ranked in
            PathMention(entry: ranked.entry, matches: matches(query, ranked.entry) ?? [])
        }
    }

    /// The files a workspace would answer with, for putting several repositories' answers in one order: installed
    /// packages come last, and a single letter must be there as typed.
    public static func files(_ paths: [String], query: String, limit: Int) -> [String] {
        let query = Array(normalized(query).utf16)
        let ranked = paths.compactMap { path -> Ranked? in
            guard let score = score(query, Folded(path), .file, fuzzy: query.count >= 2) else { return nil }
            let installed = path.hasPrefix("node_modules/") || path.contains("/node_modules/")
            return Ranked(WorkspacePath(path), group: installed ? 1 : 0, score: score)
        }
        return ranked.sorted().prefix(max(0, limit)).map(\.entry.path)
    }

    /// How well an entry fits words that are already `normalized`; lower is better, nil is no match.
    public static func score(_ query: String, _ entry: WorkspacePath) -> Int? {
        score(Array(query.utf16), Folded(entry.path), entry.kind, fuzzy: true)
    }

    /// Which letters of the path earned its score, so the marked letters explain the order. Empty when there is
    /// nothing to mark: no words, or a path that changes its length in lower case. Nil is no match.
    public static func matches(_ query: String, _ entry: WorkspacePath) -> [Int]? { matches(Array(query.utf16), entry) }

    /// The marked letters of a plain name, such as a command's. Both must be in lower case.
    public static func matches(_ query: String, name: String, fuzzy: Bool = true) -> [Int]? {
        let query = Array(query.utf16), name = Array(name.utf16)[...]
        guard !query.isEmpty else { return [] }
        guard tier(query, name, fuzzy: fuzzy) != nil else { return nil }
        return best(query, name).map { Array($0..<$0 + query.count) } ?? scattered(query, name)
    }

    static func index(of query: String, in name: String) -> Int? {
        find(Array(query.utf16), in: Array(name.utf16)[...])
    }

    /// How a name fits, from the whole name down to letters scattered over it.
    enum Tier: Int { case exact, prefix, wordPrefix, substring, fuzzy }

    static func tier(_ query: String, name: String, fuzzy: Bool = true) -> Tier? {
        tier(Array(query.utf16), Array(name.utf16)[...], fuzzy: fuzzy)
    }

    /// The words being typed after a mark such as "@" and where that mark stands: only at the start of a word, so an
    /// email address asks for nothing. `caret` counts UTF-16 units.
    public static func typed(after mark: Character, in text: String, caret: Int) -> (start: Int, query: String)? {
        let end = String.Index(utf16Offset: min(max(0, caret), text.utf16.count), in: text)
        let word = text[..<end].reversed().prefix { !$0.isWhitespace }.reversed()
        guard word.first == mark, !word.dropFirst().contains(mark) else { return nil }
        let query = String(word.dropFirst())
        return (text[..<end].utf16.count - query.utf16.count - String(mark).utf16.count, query)
    }
}

private typealias Units = ArraySlice<UInt16>

/// A path in lower case, split where its name starts.
private struct Folded {
    let path: Units
    let name: Units

    init(_ path: String) {
        self.path = Array(path.lowercased().utf16)[...]
        name = self.path[(self.path.lastIndex(of: slash).map { $0 + 1 } ?? 0)...]
    }
}

/// Better scores first, then fewer folders, shorter paths and the alphabet.
private struct Ranked: Comparable {
    let entry: WorkspacePath
    let group: Int
    let score: Int
    let depth: Int
    let length: Int

    init(_ entry: WorkspacePath, group: Int = 0, score: Int) {
        self.entry = entry
        self.group = group
        self.score = score
        depth = entry.path.utf16.count { $0 == slash }
        length = entry.path.utf16.count
    }

    static func < (a: Ranked, b: Ranked) -> Bool {
        let ranks = ((a.group, a.score, a.depth, a.length), (b.group, b.score, b.depth, b.length))
        return ranks.0 == ranks.1 ? a.entry.path.precedes(b.entry.path) : ranks.0 < ranks.1
    }
}

private let slash = UInt16(UInt8(ascii: "/"))
private let wordBreaks = Set(" -_/.".utf16)

private extension PathRanking {
    static func score(_ query: [UInt16], _ text: Folded, _ kind: WorkspacePath.Kind, fuzzy: Bool) -> Int? {
        guard !query.isEmpty else { return kind == .file ? 0 : 1 }
        if kind == .folder, named(query, text) != nil { return 0 }
        switch tier(query, text.name, fuzzy: false) {
        case .exact: return 0
        case .prefix: return 1
        case .wordPrefix: return 2
        case .substring: return 10 + (find(query, in: text.name) ?? 0) - text.name.startIndex
        case .fuzzy, nil: break
        }
        if let index = find(query, in: text.path) { return 60 + index }
        guard fuzzy else { return nil }
        if scattered(query, text.name) != nil { return 200 }
        return scattered(query, text.path) == nil ? nil : 400
    }

    static func matches(_ query: [UInt16], _ entry: WorkspacePath) -> [Int]? {
        let text = Folded(entry.path)
        guard score(query, text, entry.kind, fuzzy: true) != nil else { return nil }
        guard !query.isEmpty, text.path.count == entry.path.utf16.count else { return [] }
        if entry.kind == .folder, let folder = named(query, text) { return Array(folder.indices) }
        if let start = best(query, text.name) ?? find(query, in: text.path) {
            return Array(start..<start + query.count)
        }
        return scattered(query, text.name) ?? scattered(query, text.path) ?? []
    }

    /// A slash at the end of the words names a folder by its whole path or by its name.
    static func named(_ query: [UInt16], _ text: Folded) -> Units? {
        guard query.last == slash else { return nil }
        return [text.path, text.name].first { $0.elementsEqual(query.dropLast()) }
    }

    static func tier(_ query: [UInt16], _ name: Units, fuzzy: Bool) -> Tier? {
        if name.starts(with: query) { return name.count == query.count ? .exact : .prefix }
        if wordStart(query, name) != nil { return .wordPrefix }
        if find(query, in: name) != nil { return .substring }
        return fuzzy && scattered(query, name) != nil ? .fuzzy : nil
    }

    /// The whole run that counts most: at the name's start, at a word's start, or anywhere.
    static func best(_ query: [UInt16], _ name: Units) -> Int? {
        name.starts(with: query) ? name.startIndex : wordStart(query, name) ?? find(query, in: name)
    }

    static func wordStart(_ query: [UInt16], _ name: Units) -> Int? {
        var from = name.startIndex + 1
        while let index = find(query, in: name, from: from) {
            if wordBreaks.contains(name[index - 1]) { return index }
            from = index + 1
        }
        return nil
    }

    static func find(_ query: [UInt16], in text: Units, from: Int? = nil) -> Int? {
        let first = from ?? text.startIndex, last = text.endIndex - query.count
        guard first <= last else { return nil }
        return (first...last).first { text[$0...].starts(with: query) }
    }

    /// Each letter in order, with others between them.
    static func scattered(_ query: [UInt16], _ text: Units) -> [Int]? {
        var found: [Int] = []
        var from = text.startIndex
        for unit in query {
            guard let index = text[from...].firstIndex(of: unit) else { return nil }
            found.append(index)
            from = index + 1
        }
        return found
    }
}

extension String {
    /// Every printable ASCII letter in the order JavaScript's localeCompare gives it, a letter before its capital.
    private static let alphabet = Dictionary(uniqueKeysWithValues:
        " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz".utf8.enumerated().map { ($1, $0) })

    /// The alphabet as the Mac's lists use it, which puts "-" before "." and "a" before "B". Spelled out for ASCII, so
    /// it can't differ between systems; anything else is left to Foundation.
    func precedes(_ other: String) -> Bool {
        func rank(_ byte: UInt8) -> Int? { Self.alphabet[byte | (65...90 ~= byte ? 32 : 0)] }
        let ranks = (utf8.compactMap(rank), other.utf8.compactMap(rank))
        guard ranks.0.count == utf8.count, ranks.1.count == other.utf8.count else {
            let order = compare(other, locale: Locale(identifier: "en"))
            return order == .orderedSame ? utf16.lexicographicallyPrecedes(other.utf16) : order == .orderedAscending
        }
        // The same letters: a small one comes before its capital, which has the smaller code.
        guard ranks.0 != ranks.1 else { return other.utf8.lexicographicallyPrecedes(utf8) }
        return ranks.0.lexicographicallyPrecedes(ranks.1)
    }
}
