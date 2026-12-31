import Foundation
import ZerosCore

nonisolated struct SessionTurnFiles: Equatable, Sendable {
    let files: [TurnChange]
    let added: Int?
    let removed: Int?
    let title: String
    private let counts: [String]
    private let repeatedNames: Set<String>

    func name(_ file: TurnChange) -> String { repeatedNames.contains(file.file) ? file.path : file.file }

    var spoken: String { spoken(as: title) }

    func spoken(as label: String) -> String { ([label] + counts).joined(separator: ", ") }

    init?(_ files: [TurnChange]) {
        guard !files.isEmpty else { return nil }
        self.files = files
        var seen: Set<String> = []
        repeatedNames = Set(files.compactMap { seen.insert($0.file).inserted ? nil : $0.file })
        title = files.count == 1 ? String(localized: "Edited 1 file") : String(localized: "Edited \(files.count) files")
        let counted = files.allSatisfy(\.hasLineCounts)
        let plus = files.reduce(0) { $0 + $1.added }, minus = files.reduce(0) { $0 + $1.removed }
        added = counted && plus > 0 ? plus : nil
        removed = counted && minus > 0 ? minus : nil
        var parts: [String] = []
        if let added { parts.append(added == 1 ? String(localized: "1 line added") : String(localized: "\(added) lines added")) }
        if let removed {
            if added != nil { parts.append(String(localized: "\(removed) removed")) }
            else { parts.append(removed == 1 ? String(localized: "1 line removed") : String(localized: "\(removed) lines removed")) }
        }
        counts = parts
    }
}

nonisolated enum TurnChangeReader {
    /// A follow-up names its opening. An earlier page can leave a different prompt before it in the cache.
    static func missingOpening(_ rows: [SessionRow]) -> String? {
        var expected: String?
        for row in rows.reversed() where row.parent == nil {
            if row.startsTurn { return expected == row.id ? nil : expected }
            if let id = row.fields["steeredTurnId"]?.text { expected = expected ?? id }
        }
        return expected
    }

    static func changes(_ rows: [SessionRow]) -> [TurnChange] {
        guard missingOpening(rows) == nil else { return [] }
        let start = rows.lastIndex { $0.parent == nil && $0.startsTurn }
        let turn = rows[(start.map { $0 + 1 } ?? 0)...]
        guard turn.contains(where: { $0.parent == nil && !$0.isHidden && $0.isAgentText && !$0.isNotice }) else { return [] }
        return files(opening: start.map { rows[$0] }, rows: turn)
    }

    static func files(opening: SessionRow?, rows: ArraySlice<SessionRow>) -> [TurnChange] {
        // Even an empty list records the net result. Only older turns without one need the unfolded tool rows.
        if let files = opening?.fields["turnSummary"]?.objectValue?["files"]?.arrayValue {
            var seen: Set<String> = []
            return files.compactMap(file).filter { seen.insert($0.path).inserted }
        }
        // The caller already bounded this turn. Steering messages can separate two groups of edits.
        let entries = rows.filter { $0.parent == nil }.map(TranscriptEntry.init)
        return entries.contains { $0.content == .answer } ? TurnChange.all(entries.compactMap(\.tool?.row)) : []
    }

    private static func file(_ value: CloudJSONValue) -> TurnChange? {
        guard let fields = value.objectValue, let path = fields["path"]?.text, !path.isEmpty else { return nil }
        let range = 0...Int(Int32.max)
        let added = fields["additions"]?.integer.flatMap { range.contains($0) ? $0 : nil }
        let removed = fields["deletions"]?.integer.flatMap { range.contains($0) ? $0 : nil }
        let kind: ChangedFile.Kind
        switch fields["status"]?.text {
        case "added": kind = .added
        case "modified": kind = .modified
        case "deleted": kind = .deleted
        case "renamed": kind = .renamed
        default: return nil
        }
        return TurnChange(oldPath: fields["oldPath"]?.text, path: path, kind: kind, added: added ?? 0,
                          removed: removed ?? 0, hasLineCounts: added != nil && removed != nil)
    }
}
