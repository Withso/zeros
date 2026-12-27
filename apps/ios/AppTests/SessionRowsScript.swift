import Foundation
import ZerosCore
@testable import Zeros

/// Writes a chat's rows as the workspace stores them, two seconds apart, and says in short words what the page made of them.
nonisolated struct SessionRowsScript {
    typealias Fields = [String: CloudJSONValue]
    static let start = 1_700_000_000_000

    struct Stored {
        var id: String?
        let kind: String
        var fields: Fields
        var after = 2_000
    }

    static func rows(_ stored: [Stored]) -> [SessionRow] {
        var time = start
        return stored.enumerated().map { index, row in
            if index > 0 { time += row.after }
            return SessionRow(id: row.id ?? "m\(index)", kind: row.kind, payload: json(row.fields), createdAt: time)
        }
    }

    static func json(_ fields: Fields) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return (try? encoder.encode(fields)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    static func page(_ stored: [Stored], working: Bool = false, notes: Bool = true, _ change: (inout SessionPageInputs) -> Void = { _ in }) -> SessionPage {
        var inputs = SessionPageInputs(working: working, showsNotes: notes)
        change(&inputs)
        return SessionPage.make(rows(stored), inputs, startsHere: true) { [.text(AttributedString($1))] }
    }

    static func lines(_ page: SessionPage) -> [String] { page.items.map(line) }

    static func line(_ item: SessionItem) -> String {
        switch item {
        case .message(let message): "you: \(message.text)"
        case .words(let words): (words.isWriting ? "writing: " : words.isAnswer ? "answer: " : "words: ") + words.text
        case .work(let work): "work: \(work.title)"
        case .helpers(let card): "helpers: " + card.helpers.map { "\($0.name) | \($0.state) | \($0.line ?? "-")" }.joined(separator: "; ")
        case .line(let line): "line: \(line.text)" + (line.working ? " (working)" : "")
        case .answered: "answered"
        case .plan: "plan"
        case .note(_, let text): "note: \(text)"
        case .unknown: "unknown"
        }
    }

    static func steps(_ page: SessionPage) -> [SessionStep] {
        page.items.flatMap { item -> [SessionStep] in if case .work(let work) = item { work.steps } else { [] } } + (page.live?.work?.steps ?? [])
    }

    /// The only step of a chat with one tool row.
    static func step(_ stored: Stored) -> SessionStep? { rows([stored]).first.flatMap(SessionStepReader.step) }
}

nonisolated extension SessionRowsScript.Stored {
    typealias Fields = SessionRowsScript.Fields

    static func you(_ text: String, id: String? = nil, _ more: Fields = [:]) -> Self {
        Self(id: id, kind: "text", fields: ["role": "user", "text": .string(text)].merging(more) { $1 })
    }

    static func agent(_ text: String, id: String? = nil, _ more: Fields = [:]) -> Self {
        Self(id: id, kind: "text", fields: ["role": "agent", "text": .string(text)].merging(more) { $1 })
    }

    static func thought(_ text: String = "I look at the rows first.", lasted: Int? = nil, id: String? = nil, _ more: Fields = [:]) -> Self {
        var fields: Fields = ["role": "thought", "text": .string(text)]
        if let lasted { fields["durationMs"] = .integer(Int64(lasted)) }
        return Self(id: id, kind: "text", fields: fields.merging(more) { $1 })
    }

    static func tool(_ title: String, _ kind: String?, _ input: Fields = [:], output: CloudJSONValue? = nil, status: String = "completed",
                     call: String? = nil, id: String? = nil, _ more: Fields = [:]) -> Self {
        var fields: Fields = ["title": .string(title), "toolCallId": .string(call ?? id ?? UUID().uuidString), "status": .string(status),
                              "rawInput": .object(input)]
        fields["toolKind"] = kind.map { .string($0) }
        fields["rawOutput"] = output
        return Self(id: id ?? call, kind: "tool", fields: fields.merging(more) { $1 })
    }

    static func read(_ path: String, status: String = "completed", id: String? = nil, _ more: Fields = [:]) -> Self {
        tool("Read", "read", ["file_path": .string(path)], output: "     1\tstruct Row {}", status: status, id: id, more)
    }

    static func edit(_ path: String, status: String = "completed", id: String? = nil, _ more: Fields = [:]) -> Self {
        tool("Edit", "edit", ["file_path": .string(path), "old_string": "a\nb", "new_string": "a\nc\nd"], status: status, id: id, more)
    }

    static func search(_ pattern: String, status: String = "completed", id: String? = nil, _ more: Fields = [:]) -> Self {
        tool("Grep", "search", ["pattern": .string(pattern)], output: "a.swift:1", status: status, id: id, more)
    }

    static func run(_ command: String, _ description: String? = nil, status: String = "completed", id: String? = nil, _ more: Fields = [:]) -> Self {
        var input: Fields = ["command": .string(command)]
        input["description"] = description.map { .string($0) }
        return tool("Bash", "execute", input, output: "done", status: status, id: id, more)
    }

    static func helper(_ name: String, prompt: String = "Look for the old loader.", status: String = "in_progress", call: String,
                       output: CloudJSONValue? = nil, _ more: Fields = [:]) -> Self {
        tool("Agent", "subagent", ["description": .string(name), "prompt": .string(prompt), "subagent_type": "Explore"], output: output,
             status: status, call: call, more)
    }

    func of(_ helper: String) -> Self {
        var copy = self
        copy.fields["parentToolId"] = .string(helper)
        return copy
    }

    func later(_ milliseconds: Int) -> Self {
        var copy = self
        copy.after = milliseconds
        return copy
    }
}
