import Foundation
import ZerosCore

/// The list reads a short excerpt. Opening a row reads each message in full as it comes on screen.
nonisolated struct ReviewRow: Identifiable, Sendable {
    let comment: ReviewComment
    let reference: ReviewComment.Reference
    let revision: ReviewRevision?
    let preview: AttributedString
    let version: String

    var id: String { comment.id }
    var author: String { comment.first.author.login }
    var title: String { comment.file ?? String(localized: "Comment") }
    var place: String {
        guard let file = comment.file, let line = comment.line else { return title }
        return String(localized: "\(file), line \(line)")
    }

    var replies: String? {
        let count = comment.replies.count
        if comment.commentsTruncated { return String(localized: "\(count)+ replies") }
        guard count > 0 else { return nil }
        return count == 1 ? String(localized: "1 reply") : String(localized: "\(count) replies")
    }

    var label: String {
        let line = preview.characters.split(whereSeparator: \.isNewline).first.map(String.init) ?? title
        return "\(author): " + (line.count > 160 ? String(line.prefix(159)) + "…" : line)
    }

    init(comment: ReviewComment, reference: ReviewComment.Reference, revision: ReviewRevision? = nil) {
        version = comment.document(repository: reference.repository, number: reference.number, reading: Self.visibleBody)
        self.revision = revision
        self.comment = comment
        self.reference = reference
        let words = Self.visibleBody(comment.first.body)
        var preview = Self.words(in: Self.blocks(String(words.prefix(1024))))
        preview.link = nil
        self.preview = preview.characters.isEmpty ? AttributedString(String(localized: "Comment")) : preview
    }

    private static func words(in blocks: [SessionBlock]) -> AttributedString {
        var result = AttributedString()
        for block in blocks {
            let part: AttributedString
            switch block {
            case .text(let text), .heading(_, let text): part = text
            case .code(let code, _):
                var text = AttributedString(code)
                text.inlinePresentationIntent = .code
                part = text
            case .quote(let inside): part = words(in: inside)
            case .list(let items): part = words(in: items.flatMap(\.blocks))
            case .table(let rows): part = words(in: rows.flatMap { $0.map(SessionBlock.text) })
            case .divider, .picture, .chart, .page: continue
            }
            if !result.characters.isEmpty { result.append(AttributedString("\n")) }
            result.append(part)
        }
        return result
    }

    /// Hide GitHub's multi-line annotations in both the reader and the attachment.
    /// Literal markers in code examples are part of the example.
    static func visibleBody(_ body: String) -> String {
        guard body.contains("<!--") else { return body.trimmingCharacters(in: .whitespacesAndNewlines) }
        var result = "", hidden = false
        let lines = body.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        func read(_ line: Substring) {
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

        // The reader visits code in source order. Consume the prose before each candidate
        // first, so a fence inside a hidden note cannot change what the reader takes as code.
        var pending = lines[...]
        var reader = SessionMarkdownReader { _ in AttributedString() }
        reader.picturesAsText = true
        reader.codeLine = { text in
            // Lists and quotes strip prefixes, but preserve the original line's end index.
            while let line = pending.first, line.endIndex < text.endIndex { read(pending.removeFirst()) }
            guard !hidden, pending.first?.endIndex == text.endIndex else { return false }
            result += pending.removeFirst() + "\n"
            return true
        }
        _ = reader.blocks(lines.map(SessionMarkdownLine.init), level: 0)
        for line in pending { read(line) }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// No image views for GitHub content, even inside a list or quotation. Keep the picture's description.
    static func blocks(_ body: String) -> [SessionBlock] {
        SessionBlock.parse(Self.visibleBody(body), picturesAsText: true) { line in
            guard line.contains("<") else { return SessionInline.read(line) }
            let words = line.replacingOccurrences(of: #"(?i)<img\b[^<>]*?\balt=["']([^"'<>]+)["'][^<>]*>"#,
                                                  with: "$1", options: .regularExpression)
                .replacingOccurrences(of: #"(?i)<img\b[^<>]*>"#, with: String(localized: "Image"), options: .regularExpression)
            return SessionInline.read(words)
        }
    }
}
