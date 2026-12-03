import Foundation
import ZerosCore

nonisolated struct TranscriptPage: Sendable {
    let read: ChatCacheRead
    let groups: [TranscriptGroup]
}

nonisolated struct TranscriptEntry: Identifiable, Equatable {
    enum Content: Equatable {
        case user(String), assistant(String, [MarkdownBlock]), tool(title: String, kind: String?, detail: String), other(String)
    }
    let id: String
    let content: Content

    init(id: String, kind: String, payload: String, markdown: (String, String) -> [MarkdownBlock]) {
        self.id = id
        guard let fields = try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data(payload.utf8)) else {
            content = .other(payload)
            return
        }
        if kind == "text", case .string(let text) = fields["text"] {
            switch fields["role"] {
            case .string("user"): content = .user(text)
            case .string("agent"), .string("assistant"): content = .assistant(text, markdown(id, text))
            default: content = .other(text)
            }
        } else if kind == "tool", case .string(let title) = fields["title"] {
            let details = ["rawInput", "rawOutput", "content"].compactMap { fields[$0]?.readable }
            content = .tool(title: title, kind: fields["toolKind"]?.readable,
                            detail: details.isEmpty ? payload : details.joined(separator: "\n"))
        } else {
            content = .other(payload)
        }
    }

    var copyText: String {
        switch content {
        case .user(let text), .assistant(let text, _), .other(let text): text
        case let .tool(title, _, detail): "\(title)\n\(detail)"
        }
    }
}

private extension CloudJSONValue {
    nonisolated var readable: String? {
        if case .string(let text) = self { return text }
        if case .null = self { return nil }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(self)).map { String(decoding: $0, as: UTF8.self) }
    }
}

nonisolated struct TranscriptGroup: Identifiable {
    let id: String
    var entries: [TranscriptEntry]

    static func ordered(_ snapshot: TranscriptSnapshot, markdown: (String, String) -> [MarkdownBlock]) -> [Self] {
        let indexedIDs = Set(snapshot.rows.values.map(\.msgId))
        var contextualIDs = Set<String>()
        var groups: [Self] = []
        var previousTool: Int?
        for index in snapshot.rows.keys.sorted() {
            guard let row = snapshot.rows[index] else { continue }
            if let opening = snapshot.turnOpenings[index], !indexedIDs.contains(opening.msgId),
               contextualIDs.insert(opening.msgId).inserted {
                groups.append(Self(id: opening.msgId, entries: [.init(id: opening.msgId, kind: opening.kind, payload: opening.payload, markdown: markdown)]))
                previousTool = nil
            }
            let entry = TranscriptEntry(id: row.msgId, kind: row.kind, payload: row.payload, markdown: markdown)
            if case .tool = entry.content {
                if previousTool == index - 1 {
                    groups[groups.count - 1].entries.append(entry)
                } else {
                    groups.append(Self(id: row.msgId, entries: [entry]))
                }
                previousTool = index
            } else {
                groups.append(Self(id: row.msgId, entries: [entry]))
                previousTool = nil
            }
        }
        return groups
    }
}
