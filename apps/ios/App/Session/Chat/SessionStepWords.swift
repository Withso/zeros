import Foundation
import ZerosCore

/// What a step is called, once it is over and while it runs.
nonisolated struct SessionStepName: Equatable, Sendable {
    var kind: SessionStep.Kind
    var title: String
    var doing: String
    var note: String?

    init(_ kind: SessionStep.Kind, _ title: String, _ doing: String, note: String? = nil) {
        self.kind = kind
        self.title = title
        self.doing = doing
        self.note = note
    }

    /// The same words in both, for a step that is named after a tool or a helper.
    init(_ kind: SessionStep.Kind, _ name: String) { self.init(kind, name, name) }

    /// Words of the agent or its tools, told as something it did.
    init(_ kind: SessionStep.Kind, order: String) {
        let told = SessionVerbs.tell(order)
        self.init(kind, told?.done ?? order, told?.doing ?? order)
    }
}

/// Small helpers for the names.
nonisolated enum SessionStepWords {
    /// One line of a command or a pattern, short enough for a row that cuts it anyway.
    static func short(_ text: String, _ limit: Int = 120) -> String { ToolFace.oneLine(text, limit: limit) }

    static func name(_ path: String) -> String { ToolFace.basename(path) }

    /// A folder as you know it: the workspace keeps its files under a long path of its own, which says nothing here.
    static func folder(_ path: String) -> String {
        guard path.hasPrefix("/") else { return path.hasPrefix("./") ? String(path.dropFirst(2)) : path }
        return path.split(separator: "/").suffix(3).joined(separator: "/")
    }

    /// "developer.apple.com" for a page's address.
    static func host(_ address: String) -> String {
        guard let host = URL(string: address)?.host(), !host.isEmpty else { return short(address, 60) }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    /// "Get issue" for `get_issue`, `getIssue` and `get-issue`.
    static func tool(_ name: String) -> String {
        let spaced = name.replacing(#/([a-z0-9])([A-Z])/#) { "\($0.1) \($0.2)" }.replacing(#/[_\-\s]+/#, with: " ")
            .trimmingCharacters(in: .whitespaces).lowercased()
        return spaced.isEmpty ? name : spaced.prefix(1).uppercased() + spaced.dropFirst()
    }

    /// A connected tool's own name. In Cloud it ends in the id of its settings.
    static func server(_ name: String) -> String {
        let plain = name.replacing(#/_[0-9a-f]{32}$/#, with: "").replacing(#/[_\s]+/#, with: " ").trimmingCharacters(in: .whitespaces)
        return plain.isEmpty ? name : plain.prefix(1).uppercased() + plain.dropFirst()
    }

    /// Markdown as one plain line: the first that says something, for a row and for a helper's second line.
    static func firstLine(_ markdown: String, _ limit: Int = 160) -> String? {
        for line in markdown.split(whereSeparator: \.isNewline) {
            let text = line.trimmingCharacters(in: .whitespaces)
            if text.isEmpty || text.hasPrefix("```") || text.allSatisfy({ "-*_= ".contains($0) }) { continue }
            // Most lines begin with a letter, and then there is no mark of a heading or a list to take off.
            let isMarked = text.first.map { "#>-*+0123456789".contains($0) } ?? false
            let line = isMarked ? text.replacing(#/^(?:#{1,6}|>+|[-*+]|\d{1,3}[.)])\s+/#, with: "") : text
            let words = line.contains { "`*_~[<\\".contains($0) } ? SessionPlan.plain(line) : line
            guard !words.isEmpty else { continue }
            return words.count > limit ? words.prefix(limit).trimmingCharacters(in: .whitespaces) + "…" : words
        }
        return nil
    }

    /// "Thought for 8s", or "Thought" when nobody knows how long, or it was under a second.
    static func thought(_ milliseconds: Int?) -> String {
        guard let time = milliseconds.flatMap({ runDuration(milliseconds: $0) }) else { return String(localized: "Thought") }
        return String(localized: "Thought for \(time)")
    }

    static let thinking = String(localized: "Thinking")
    static let writing = String(localized: "Writing")
    static let waitingForTasks = String(localized: "Waiting for background tasks")

    static func waiting(helpers count: Int) -> String {
        count == 1 ? String(localized: "Waiting for 1 helper") : String(localized: "Waiting for \(count) helpers")
    }
}
