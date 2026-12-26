import Foundation

/// A file the workspace changed against the branch it started from.
public struct ChangedFile: Equatable, Hashable, Sendable, Identifiable {
    public enum Kind: Sendable { case modified, added, deleted, renamed, conflicted }

    /// Where it is in the workspace, with its repository's folder in front where there are several.
    public let path: String
    public let oldPath: String?
    public let kind: Kind
    /// Nil where nobody counted: a file git doesn't know yet.
    public let additions: Int?
    public let deletions: Int?
    public let binary: Bool
    /// Git doesn't know the file yet, so only its content can be shown.
    public let untracked: Bool
    /// Which repository, in a workspace with several, and the file's path in it.
    public let repository: String?
    public let repositoryPath: String

    public init(repositoryPath: String, oldPath: String? = nil, kind: Kind, additions: Int? = nil, deletions: Int? = nil,
                binary: Bool = false, untracked: Bool = false, repository: String? = nil, prefix: String? = nil) {
        self.repositoryPath = repositoryPath
        path = prefix.map { "\($0)/\(repositoryPath)" } ?? repositoryPath
        self.oldPath = oldPath
        self.kind = kind
        self.additions = additions
        self.deletions = deletions
        self.binary = binary
        self.untracked = untracked
        self.repository = repository
    }

    public var id: String { path }
    public var name: String { path.split(separator: "/").last.map(String.init) ?? path }
    /// The folder it is in; empty at the top.
    public var folder: String { path.split(separator: "/").dropLast().joined(separator: "/") }
}

/// Everything a workspace changed, sorted by folder as a file list is: a folder before the files beside it, both by name.
public struct WorkspaceChanges: Equatable, Sendable {
    public struct Folder: Equatable, Sendable, Identifiable {
        public let path: String
        public let files: [ChangedFile]
        public var id: String { path }
    }

    public let folders: [Folder]

    public init(_ files: [ChangedFile]) {
        var seen = Set<String>()
        let unique = files.filter { seen.insert($0.path).inserted }
        folders = Dictionary(grouping: unique, by: \.folder).map { path, files in
            Folder(path: path, files: files.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending })
        }.sorted { Self.comes($0.path, before: $1.path) }
    }

    private static func comes(_ left: String, before right: String) -> Bool {
        let left = left.split(separator: "/"), right = right.split(separator: "/")
        for (one, other) in zip(left, right) where one != other {
            let order = one.localizedStandardCompare(other)
            return order == .orderedSame ? one < other : order == .orderedAscending
        }
        // One is inside the other.
        return left.count > right.count
    }

    /// The file a path means: its own, or the full one an agent edited it by, which begins outside the repository.
    public func file(at path: String) -> ChangedFile? {
        let files = files
        return files.first { $0.path == path }
            ?? files.filter { path.hasSuffix("/" + $0.path) || path.hasSuffix("/" + $0.repositoryPath) }.max { $0.path.count < $1.path.count }
    }

    /// The files in the order the list shows them, which is the order the arrows of one file go through.
    public var files: [ChangedFile] { folders.flatMap(\.files) }
    public var additions: Int { files.reduce(0) { $0 + ($1.additions ?? 0) } }
    public var deletions: Int { files.reduce(0) { $0 + ($1.deletions ?? 0) } }
}

/// The answers to `git.diff` with only the files, and to `git.status`, for one repository.
public enum WorkspaceChangeAnswers {
    private struct Diff: Decodable {
        struct File: Decodable {
            let path: String
            let oldPath: String?
            let status: String
            let additions: Int?
            let deletions: Int?
            let binary: Bool?
        }

        let files: [File]?
    }

    private struct Status: Decodable { let untracked: [String]? }

    /// `prefix` is the repository's folder in a workspace with several repositories.
    public static func files(diff: CloudJSONValue, status: CloudJSONValue?, repository: String? = nil, prefix: String? = nil) throws -> [ChangedFile] {
        let answer: Diff = try diff.decoded()
        var files = (answer.files ?? []).map { file in
            let kind: ChangedFile.Kind = switch file.status {
            case "added": .added
            case "deleted": .deleted
            case "renamed": .renamed
            case "conflicted": .conflicted
            default: .modified
            }
            return ChangedFile(repositoryPath: file.path, oldPath: file.oldPath, kind: kind, additions: file.additions,
                               deletions: file.deletions, binary: file.binary ?? false, repository: repository, prefix: prefix)
        }
        if let status, let untracked = try (status.decoded() as Status).untracked {
            files += untracked.map { ChangedFile(repositoryPath: $0, kind: .added, untracked: true, repository: repository, prefix: prefix) }
        }
        return files
    }
}

/// What one file's page shows.
public enum FileChange: Equatable, Sendable {
    case lines([Passage])
    case image(Data)
    /// Pictures the phone can't show, programs, archives.
    case binary
    case tooLarge
    /// Only its name or its rights changed.
    case noLines
    case missing

    /// Lines of the file that belong together: what changed, with the unchanged lines around it.
    public struct Passage: Equatable, Sendable {
        public let lines: [Line]
        /// Where it begins in the old file and in the new one.
        let old: Int
        let new: Int
        func start(_ side: Line.Kind) -> Int { side == .removed ? old : new }

        public var additions: Int { lines.count { $0.kind == .added } }
        public var deletions: Int { lines.count { $0.kind == .removed } }
        /// The lines of the new file it covers, or of the old one where nothing is left of them.
        public var range: ClosedRange<Int>? {
            let new = lines.filter { $0.kind != .removed }
            guard let first = (new.first ?? lines.first)?.number, let last = (new.last ?? lines.last)?.number else { return nil }
            return first...max(first, last)
        }

        public init(lines: [Line], old: Int = 0, new: Int = 1) {
            self.lines = lines
            self.old = old
            self.new = new
        }
    }

    public struct Line: Equatable, Sendable {
        public enum Kind: Sendable { case context, added, removed }
        public let kind: Kind
        /// Its place in the new file; a removed line's in the old one.
        public let number: Int
        public let text: String

        public init(_ kind: Kind, _ number: Int, _ text: String) {
            self.kind = kind
            self.number = number
            self.text = text
        }
    }
}

extension FileChange {
    private struct Diff: Decodable {
        struct Hunk: Decodable {
            let oldStart: Int
            let newStart: Int
            let body: String
        }

        let hunks: [Hunk]
        let summary: Bool?
    }

    private struct File: Decodable {
        let kind: String
        let content: String?
        let dataUrl: String?
    }

    /// The answer to `git.diff` for one file.
    public init(diff: CloudJSONValue, binary: Bool) throws {
        let answer: Diff = try diff.decoded()
        if answer.summary == true, answer.hunks.isEmpty { self = binary ? .binary : .tooLarge; return }
        guard !answer.hunks.isEmpty else { self = binary ? .binary : .noLines; return }
        self = .lines(answer.hunks.map { Self.passage($0.body, old: $0.oldStart, new: $0.newStart) })
    }

    /// The answer to `file.read` for a file git doesn't know yet: all of it is new.
    public init(file: CloudJSONValue) throws {
        let answer: File = try file.decoded()
        switch answer.kind {
        case "text":
            var lines = Self.split(answer.content ?? "")
            if lines.last == "" { lines.removeLast() }
            self = lines.isEmpty ? .noLines : .lines([Passage(lines: lines.enumerated().map { Line(.added, $0.offset + 1, Self.clean($0.element)) })])
        case "image":
            self = answer.dataUrl.flatMap(Self.data).map(FileChange.image) ?? .binary
        case "binary": self = .binary
        case "too-large": self = .tooLarge
        default: self = .missing
        }
    }

    private static func data(_ url: String) -> Data? {
        guard let comma = url.firstIndex(of: ","), url[..<comma].hasSuffix(";base64") else { return nil }
        return Data(base64Encoded: String(url[url.index(after: comma)...]))
    }

    /// By scalars: Swift takes "\r\n" for one letter, which would join the lines of a file from Windows.
    private static func split(_ text: String) -> [String] {
        text.unicodeScalars.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
    }

    private static func passage(_ body: String, old: Int, new: Int) -> Passage {
        let start = (old: old, new: new)
        var old = old, new = new, lines: [Line] = []
        for text in split(body) {
            guard let mark = text.unicodeScalars.first else { continue }
            let rest = clean(String(text.unicodeScalars.dropFirst()))
            switch mark {
            case "+": lines.append(Line(.added, new, rest)); new += 1
            case "-": lines.append(Line(.removed, old, rest)); old += 1
            case " ": lines.append(Line(.context, new, rest)); old += 1; new += 1
            default: break // The "@@" line and "\ No newline at end of file".
            }
        }
        return Passage(lines: lines, old: start.old, new: start.new)
    }

    /// The change as `git diff` writes it, to share it: without the lines git leaves out, and with spaces for tabs.
    public func text(of file: ChangedFile) -> String? {
        guard case .lines(let passages) = self else { return nil }
        var out = ["--- " + (file.kind == .added ? "/dev/null" : "a/" + (file.oldPath ?? file.repositoryPath)),
                   "+++ " + (file.kind == .deleted ? "/dev/null" : "b/" + file.repositoryPath)]
        for passage in passages {
            func place(_ side: Line.Kind) -> String {
                let lines = passage.lines.filter { $0.kind == .context || $0.kind == side }
                return "\(passage.start(side)),\(lines.count)"
            }
            out.append("@@ -\(place(.removed)) +\(place(.added)) @@")
            out += passage.lines.map { ($0.kind == .added ? "+" : $0.kind == .removed ? "-" : " ") + $0.text }
        }
        return out.joined(separator: "\n") + "\n"
    }

    /// A line without the "\r" of a file from Windows, and with tabs as wide as an editor shows them.
    private static func clean(_ text: String) -> String {
        var text = text
        if text.unicodeScalars.last == "\r" { text.unicodeScalars.removeLast() }
        guard text.contains("\t") else { return text }
        var out = "", column = 0
        for letter in text {
            if letter == "\t" {
                let step = 4 - column % 4
                out += String(repeating: " ", count: step)
                column += step
            } else {
                out.append(letter)
                column += 1
            }
        }
        return out
    }
}

extension CloudJSONValue {
    /// The value read as a type of its own.
    func decoded<Value: Decodable>() throws -> Value {
        try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(self))
    }
}
