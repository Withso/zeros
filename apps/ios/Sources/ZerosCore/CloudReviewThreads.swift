import Foundation

public struct CloudReviewEvent: Decodable, Sendable {
    let id: Int
    let kind: String
    let createdAt: Double
    let author: String
    let body: String
    let url: String?
}

public struct CloudReviewThreads: Decodable, Sendable {
    struct Thread: Codable, Sendable {
        let id: String
        let path: String
        let side: String
        let startLine: Int?
        let originalStartLine: Int?
        let line: Int?
        let isResolved: Bool
        let isOutdated: Bool
        let commentsTruncated: Bool
        let comments: [ReviewComment.Message]
    }

    public let headSha: String
    public let baseSha: String
    public let threadsTruncated: Bool
    let threads: [Thread]

    public func matches(_ pull: CloudPullRequest?) -> Bool {
        (pull?.headSha ?? headSha) == headSha && (pull?.baseSha ?? baseSha) == baseSha
    }
}

public struct ReviewComment: Codable, Identifiable, Sendable {
    public struct Reference: Codable, Sendable, Equatable {
        public let repository: String
        public let number: Int
        public let id: String
        public let url: String?
    }

    public func reference(repository: String, number: Int) -> Reference {
        Reference(repository: repository, number: number, id: id, url: first.url)
    }

    public struct Message: Codable, Identifiable, Sendable {
        public struct Author: Codable, Sendable {
            public let login: String
            let kind: String
        }
        public let id: String
        public let author: Author
        public let body: String
        public let url: String?
        let createdAt: Double
    }

    public let id: String
    private let source: String
    private let thread: CloudReviewThreads.Thread?
    public let first: Message
    public var replies: ArraySlice<Message> { thread?.comments.dropFirst() ?? [] }
    public var commentsTruncated: Bool { thread?.commentsTruncated == true }
    public var file: String? { thread?.path.split(separator: "/").last.map(String.init) }
    public var line: Int? { thread?.line }

    public static func all(_ inline: CloudReviewThreads?, _ timeline: [CloudReviewEvent]) -> [Self] {
        var rows = timeline.compactMap { event -> Self? in
            guard ["review", "comment"].contains(event.kind), !visibleBody(event.body).isEmpty else { return nil }
            let bot = event.author.lowercased().hasSuffix("[bot]")
            let author = Message.Author(login: bot ? String(event.author.dropLast(5)) : event.author, kind: bot ? "bot" : "human")
            let message = Message(id: String(event.id), author: author, body: event.body, url: event.url, createdAt: event.createdAt)
            return Self(id: "\(event.kind):\(event.id)", source: event.kind == "review" ? "review" : "conversation comment",
                        thread: nil, first: message)
        }
        for thread in inline?.threads ?? [] {
            guard !thread.isResolved, !thread.isOutdated, let line = thread.line, line > 0,
                  let first = thread.comments.first else { continue }
            rows.append(Self(id: "github:" + thread.id, source: "thread comment", thread: thread, first: first))
        }
        return rows.sorted { $0.first.createdAt < $1.first.createdAt }
    }

    /// Hide GitHub's multi-line annotations in both the reader and the attachment.
    /// Literal markers in code examples are part of the example.
    public static func visibleBody(_ body: String) -> String {
        guard body.contains("<!--") else { return body.trimmingCharacters(in: .whitespacesAndNewlines) }
        var result = "", hidden = false
        var fence: (mark: Character, length: Int)?
        for line in body.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            if !hidden {
                let text = line.drop(while: { $0 == " " || $0 == ">" || $0 == "\t" })
                if let open = fence {
                    let marks = text.prefix(while: { $0 == open.mark })
                    if marks.count >= open.length, text[marks.endIndex...].allSatisfy(\.isWhitespace) { fence = nil }
                    result += line + "\n"
                    continue
                }
                if line.hasPrefix("    ") || line.first == "\t" {
                    result += line + "\n"
                    continue
                }
                if let mark = text.first, mark == "`" || mark == "~" {
                    let count = text.prefix(while: { $0 == mark }).count
                    if count >= 3 {
                        fence = (mark, count)
                        result += line + "\n"
                        continue
                    }
                }
            }
            var rest = line
            while !rest.isEmpty {
                if hidden {
                    guard let end = rest.range(of: "-->") else { break }
                    rest = rest[end.upperBound...]
                    hidden = false
                } else if rest.hasPrefix("<!--") {
                    hidden = true
                    rest = rest.dropFirst(4)
                    result += "\n"
                } else if rest.first == "`" {
                    let open = rest.prefix(while: { $0 == "`" })
                    result += open
                    rest = rest[open.endIndex...]
                    if let end = rest.range(of: open) {
                        result += rest[..<end.upperBound]
                        rest = rest[end.upperBound...]
                    }
                } else {
                    result.append(rest.removeFirst())
                }
            }
            if !hidden { result += "\n" }
        }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Matches the desktop's Markdown attachment, including quoted blank lines in replies.
    public func document(repository: String, number: Int) -> String {
        let bot = first.author.kind == "bot" || first.author.login.lowercased().hasSuffix("[bot]")
        var lines = ["# GitHub PR \(repository)#\(number) \(source) by \(first.author.login)" + (bot ? " (bot)" : ""), ""]
        if let thread, let line {
            let start = thread.startLine ?? thread.originalStartLine ?? line
            let range = start < line ? "\(start)–\(line)" : "\(line)"
            lines.append("File: `\(thread.path):\(range)`" + (thread.side == "LEFT" ? " (removed side)" : ""))
            lines.append("Status: unresolved")
        }
        if let url = first.url { lines.append("Link: " + url) }
        lines += ["", Self.visibleBody(first.body)]
        if !replies.isEmpty { lines += ["", "## Replies"] }
        for reply in replies {
            lines += ["", "**\(reply.author.login)**:"]
            let body = Self.visibleBody(reply.body)
            lines += body.components(separatedBy: "\n").map { $0.isEmpty ? ">" : "> " + $0 }
        }
        if commentsTruncated { lines += ["", "More replies are available on GitHub"] }
        return lines.joined(separator: "\n") + "\n"
    }

    public func fileName(number: Int) -> String {
        func clean(_ value: String) -> String {
            let safe = value.replacingOccurrences(of: "[^A-Za-z0-9._-]+", with: "-", options: .regularExpression)
            return String(safe.trimmingCharacters(in: CharacterSet(charactersIn: "-")).prefix(48))
        }
        if let file, let line { return "pr\(number)-\(clean(file))-L\(line).md" }
        let author = clean(first.author.login)
        return "pr\(number)-comment-\(author.isEmpty ? "github" : author).md"
    }
}
