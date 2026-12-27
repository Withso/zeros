import Foundation
import ZerosCore

/// A page an agent made. It comes along as text, or it is a file of the workspace.
nonisolated struct SessionShownPage: Identifiable, Equatable, Sendable {
    enum Source: Equatable, Sendable {
        case text(String)
        case path(String)
    }

    let id: String
    let title: String
    let source: Source
}

/// Zeros' own tools that show a chart or a page. What they give back stands in the chat by itself, and everything else
/// they do is a step.
nonisolated enum SessionShown {
    private static let charts = "visualize_present", pages = "artifact_present"

    /// What this call shows. Nil for every other call, and for one that didn't end well or can't be read.
    static func blocks(_ row: SessionRow) -> [SessionBlock]? {
        guard mayShow(row) else { return nil }
        let blocks: [SessionBlock]
        if SessionConnector.own(row) == charts {
            blocks = given(row, behind: "zeros-visualization-v1\n").map { SessionShownDocument($0).blocks } ?? []
        } else {
            blocks = given(row, behind: "zeros-html-artifact-v1\n").flatMap { page($0, id: row.id) }.map { [.page($0)] } ?? []
        }
        return blocks.isEmpty ? nil : blocks
    }

    /// Without reading what it gave back.
    static func mayShow(_ row: SessionRow) -> Bool {
        guard row.kind == "tool", row.toolKind == "mcp", row.status == "completed", row.fields["resultRetracted"] != .bool(true),
              let tool = SessionConnector.own(row) else { return false }
        return tool == charts || tool == pages
    }

    /// What such a step is called. Its text is meant for this app and never shown.
    static func name(_ row: SessionRow) -> SessionStepName? {
        guard row.toolKind == "mcp", let tool = SessionConnector.own(row) else { return nil }
        switch tool {
        case "visualize_create": return SessionStepName(.connector, String(localized: "Prepared a chart"), String(localized: "Preparing a chart"))
        case "visualize_compile": return SessionStepName(.connector, String(localized: "Checked a chart"), String(localized: "Checking a chart"))
        case charts: return SessionStepName(.connector, String(localized: "Showed a chart"), String(localized: "Showing a chart"))
        case pages: return SessionStepName(.connector, String(localized: "Showed a page"), String(localized: "Showing a page"))
        default: return nil
        }
    }

    // MARK: What the tool gave back

    /// The tool gives no more than this many letters, and nothing that lies so deep in itself.
    private static let longest = 48_000, deepest = 32

    private static func given(_ row: SessionRow, behind sign: String) -> [String: CloudJSONValue]? {
        let texts = (row.fields["content"]?.arrayValue ?? []).lazy.compactMap { $0.objectValue?["content"]?.objectValue?["text"]?.text }
        // Some programs keep only the raw answer.
        let text = texts.first { $0.hasPrefix(sign) } ?? SessionStepOutput.text(row)
        guard text.hasPrefix(sign) else { return nil }
        let json = text.dropFirst(sign.count)
        guard json.utf16.count <= longest, depth(json) <= deepest else { return nil }
        return try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data(json.utf8))
    }

    /// How many lists stand inside each other: reading too many would end the app.
    private static func depth(_ json: Substring) -> Int {
        var depth = 0, deepest = 0, isText = false, isMarked = false
        for letter in json.utf8 {
            if isMarked { isMarked = false; continue }
            switch letter {
            case UInt8(ascii: "\""): isText.toggle()
            case UInt8(ascii: "\\"): isMarked = true
            case UInt8(ascii: "["), UInt8(ascii: "{"): if !isText { depth += 1; deepest = max(deepest, depth) }
            case UInt8(ascii: "]"), UInt8(ascii: "}"): if !isText { depth -= 1 }
            default: break
            }
        }
        return deepest
    }

    private static func page(_ fields: [String: CloudJSONValue], id: String) -> SessionShownPage? {
        let source: SessionShownPage.Source
        let fallback: String
        if let path = fields["path"]?.text {
            guard isPage(path) else { return nil }
            (source, fallback) = (.path(path), SessionStepWords.name(path))
        } else {
            guard fields.words("html") != nil, let html = fields["html"]?.text else { return nil }
            (source, fallback) = (.text(html), String(localized: "Page"))
        }
        return SessionShownPage(id: id, title: fields["title"]?.shownLabel ?? fallback, source: source)
    }

    /// The names that the tool itself takes: a page below the workspace's folder.
    private static func isPage(_ path: String) -> Bool {
        guard path.utf16.count <= 512, path.wholeMatch(of: #/.*[^\/]\.html?/#.ignoresCase()) != nil, !path.hasPrefix("~"),
              !path.unicodeScalars.contains(where: { $0 == "\\" || $0 == ":" || $0.value < 32 || $0.value == 127 }) else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { !["", ".", ".."].contains($0) }
    }
}
