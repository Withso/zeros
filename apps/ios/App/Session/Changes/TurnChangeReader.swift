import ZerosCore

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

    static func changes(_ rows: [SessionRow], for answer: String? = nil) -> [TurnChange] {
        guard missingOpening(rows) == nil else { return [] }
        let start = rows.lastIndex { $0.parent == nil && $0.startsTurn }
        if let answer, start.map({ rows[$0].id }) != answer { return [] }
        let turn = rows[(start.map { $0 + 1 } ?? 0)...]
        guard turn.contains(where: { $0.parent == nil && !$0.isHidden && $0.isAgentText && !$0.isNotice }) else { return [] }

        // Even an empty list records the net result. Only older turns without one need the unfolded tool rows.
        if let start, let files = rows[start].fields["turnSummary"]?.objectValue?["files"]?.arrayValue {
            var seen: Set<String> = []
            return files.compactMap(file).filter { seen.insert($0.path).inserted }
        }
        let legacy = turn.filter { $0.parent == nil }.map(TranscriptEntry.init)
        let after = legacy.lastIndex(where: \.isUser).map { $0 + 1 } ?? 0
        let entries = legacy[after...]
        return entries.contains { $0.content == .answer } ? TurnChange.all(entries.compactMap(\.tool?.row)) : []
    }

    private static func file(_ value: CloudJSONValue) -> TurnChange? {
        guard let fields = value.objectValue, let path = fields["path"]?.text, !path.isEmpty,
              let added = fields["additions"]?.integer, let removed = fields["deletions"]?.integer,
              (0...Int(Int32.max)).contains(added), (0...Int(Int32.max)).contains(removed) else { return nil }
        let kind: ChangedFile.Kind
        switch fields["status"]?.text {
        case "added": kind = .added
        case "modified": kind = .modified
        case "deleted": kind = .deleted
        case "renamed": kind = .renamed
        default: return nil
        }
        return TurnChange(oldPath: fields["oldPath"]?.text, path: path, kind: kind, added: added, removed: removed)
    }
}
