import Foundation
import ZerosCore

/// Your messages, and what a turn took.
nonisolated enum SessionTurnReader {
    static func message(_ row: SessionRow) -> SessionMessage {
        let mine = row.fields["autoAction"]?.text == nil && row.fields["localFrom"]?.objectValue == nil
        return SessionMessage(id: row.id, text: row.words, attachments: attachments(row), sentAt: row.createdAt,
                              canEdit: mine && row.startsTurn)
    }

    /// The message's own list, or the files among the pieces it was written in.
    private static func attachments(_ row: SessionRow) -> [SessionAttachment] {
        var items = (row.fields["attachments"]?.arrayValue ?? []).compactMap(\.objectValue)
        if items.isEmpty {
            items = (row.fields["segments"]?.arrayValue ?? []).compactMap(\.objectValue).filter { $0["type"]?.text == "attachment" }
        }
        var ids: Set<String> = []
        return items.prefix(100).enumerated().compactMap { index, item in
            guard let name = item["name"]?.text else { return nil }
            let own = item["attachmentId"]?.text ?? "\(row.id)-\(index)"
            let id = ids.insert(own).inserted ? own : "\(own)-\(index)"
            let type = item["mimeType"]?.text
            return SessionAttachment(id: id, name: name, mimeType: type,
                                     isImage: item["kind"]?.text == "image" || type?.hasPrefix("image/") == true,
                                     bytes: item["size"]?.integer, path: item["diskPath"]?.text, thumbnail: item["thumbnailUri"]?.text)
        }
    }

    /// Nil until the workspace has written what the turn took.
    static func turn(_ row: SessionRow) -> SessionTurn? {
        guard let summary = row.fields["turnSummary"]?.objectValue else { return nil }
        let usage = summary["usage"]?.objectValue ?? [:], run = summary["run"]?.objectValue ?? [:]
        let agent = summary["agentId"]?.text
        let isCodex = agent?.contains("codex") == true, isExact = usage["accountingVersion"]?.integer == 1
        var turn = SessionTurn(agent: agent, model: run["model"]?.text, effort: run["effort"]?.text)
        turn.startedAt = summary["startedAt"]?.milliseconds ?? row.createdAt
        turn.endedAt = summary["endedAt"]?.milliseconds
        turn.cached = usage["cacheReadTokens"]?.integer
        turn.written = usage["outputTokens"]?.integer
        // Older counts leave out what came from the cache; Codex's never did.
        turn.read = usage["inputTokens"]?.integer.map { read in
            isExact || isCodex ? read : read + (turn.cached ?? 0) + (usage["cacheWriteTokens"]?.integer ?? 0)
        }
        if isExact, !isCodex || usage["costKind"]?.text == "estimated" { turn.dollars = usage["totalCostUsd"]?.number }
        return turn
    }
}

private extension CloudJSONValue {
    nonisolated var number: Double? {
        switch self {
        case .integer(let value): Double(value)
        case .number(let value): value.isFinite ? value : nil
        default: nil
        }
    }
}
