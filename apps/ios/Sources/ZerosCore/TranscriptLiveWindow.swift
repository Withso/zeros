import Foundation

/// The newest rows of a chat as its running workspace has them. An answer that is being written stands here while it grows,
/// seconds before the history has it.
public struct TranscriptLiveWindow: Equatable, Sendable {
    /// How many rows are asked for. What is older comes from the history.
    public static let limit = 40

    let rows: [CloudMessageRow]
    /// The message that opened the turn, when the window begins in the middle of it.
    let opening: CloudMessageRow?
    private let epoch: String
    private let sequence: Int

    /// What to ask `messages.window` with.
    public static func request(_ chatID: String) -> [String: CloudJSONValue] {
        ["chatId": .string(chatID), "limit": .integer(Int64(limit))]
    }

    /// The result of `messages.window`. Nil when the workspace doesn't number its changes, so nothing could follow.
    public init?(_ result: CloudJSONValue) {
        guard let fields = result.fields, let feed = Feed(fields["messageFeed"]), case .array(let messages)? = fields["messages"] else { return nil }
        rows = messages.compactMap(CloudMessageRow.init)
        guard rows.count == messages.count, Set(rows.map(\.msgId)).count == rows.count else { return nil }
        opening = fields["turnOpening"].flatMap(CloudMessageRow.init)
        epoch = feed.epoch
        sequence = feed.sequence
    }

    private init(rows: [CloudMessageRow], opening: CloudMessageRow?, feed: Feed) {
        self.rows = rows
        self.opening = opening
        epoch = feed.epoch
        sequence = feed.sequence
    }

    /// What to ask `messages.changes` with.
    public func changes(_ chatID: String) -> [String: CloudJSONValue] {
        Self.request(chatID).merging(["epoch": .string(epoch), "after": .integer(Int64(sequence))]) { $1 }
    }

    /// The window with the result of `messages.changes` in it, or nil when the whole window has to be read again: rows were
    /// removed, the workspace started anew, or a row is missing.
    public func taking(_ result: CloudJSONValue) -> Self? {
        guard let fields = result.fields, fields["reset"] != .bool(true), let feed = Feed(fields["messageFeed"]),
              feed.epoch == epoch, feed.sequence >= sequence else { return nil }
        if fields["unchanged"] == .bool(true) { return Self(rows: rows, opening: opening, feed: feed) }
        guard case .array(let ids)? = fields["ids"], case .array(let changed)? = fields["messages"] else { return nil }
        var known = Dictionary((rows + [opening].compactMap(\.self)).map { ($0.msgId, $0) }) { first, _ in first }
        for value in changed {
            guard let row = CloudMessageRow(value) else { return nil }
            known[row.msgId] = row
        }
        var next: [CloudMessageRow] = [], opens: CloudMessageRow?
        for id in ids {
            guard case .string(let id) = id, let row = known[id] else { return nil }
            next.append(row)
        }
        if case .string(let id)? = fields["turnOpeningId"] {
            guard let row = fields["turnOpening"].flatMap(CloudMessageRow.init) ?? known[id] else { return nil }
            opens = row
        }
        return Self(rows: next, opening: opens, feed: feed)
    }

    private struct Feed {
        let epoch: String
        let sequence: Int

        init?(_ value: CloudJSONValue?) {
            guard let fields = value?.fields, case .string(let epoch)? = fields["epoch"], let sequence = fields["sequence"]?.whole else { return nil }
            self.epoch = epoch
            self.sequence = sequence
        }
    }
}

public extension TranscriptSnapshot {
    /// The history with the workspace's newest rows at its end. Where the two don't meet, it stays as it is: the history
    /// is too far behind, and a gap would look like the whole chat.
    func showing(_ live: TranscriptLiveWindow) -> TranscriptSnapshot {
        let places = Dictionary(live.rows.enumerated().map { ($1.msgId, $0) }) { first, _ in first }
        var start: Int?
        // The newest row that both have says where the window stands.
        for index in rows.keys.sorted(by: >) {
            if let row = rows[index], let place = places[row.msgId] {
                start = index - place
                break
            }
        }
        if rows.isEmpty, messageCount == 0, live.opening == nil, live.rows.count < TranscriptLiveWindow.limit { start = 0 }
        guard let start, start >= 0 else { return self }
        // The window can begin before what is loaded, and nothing may stand twice.
        var merged = rows.filter { $0.key < start && places[$0.value.msgId] == nil }
        for (place, row) in live.rows.enumerated() { merged[start + place] = CloudIndexedMessage(row, at: start + place) }
        var openings = turnOpenings.filter { $0.key < start }
        if merged[start - 1] == nil { openings[start] = live.opening ?? turnOpenings[start] }
        return TranscriptSnapshot(revision: revision, messageCount: start + live.rows.count, rows: merged, historyState: historyState,
                                  turnOpenings: openings)
    }

    /// The chat without a message and what came after it.
    func ending(before id: String) -> TranscriptSnapshot {
        guard let end = rows.first(where: { $0.value.msgId == id })?.key else { return self }
        return TranscriptSnapshot(revision: revision, messageCount: end, rows: rows.filter { $0.key < end }, historyState: historyState,
                                  turnOpenings: turnOpenings.filter { $0.key < end })
    }

    /// The history has all of the window, and nothing shorter.
    func covers(_ live: TranscriptLiveWindow) -> Bool {
        let held = Dictionary(rows.values.map { ($0.msgId, $0.payload.utf8.count) }) { first, _ in first }
        return live.rows.allSatisfy { row in held[row.msgId].map { $0 >= row.payload.utf8.count } ?? false }
    }
}

private extension CloudMessageRow {
    init?(_ value: CloudJSONValue) {
        guard let fields = value.fields, case .string(let id)? = fields["msgId"], !id.isEmpty, case .string(let kind)? = fields["kind"],
              case .string(let payload)? = fields["payload"], let time = fields["createdAt"]?.whole else { return nil }
        self.init(msgId: id, kind: kind, payload: payload, createdAt: time)
    }
}

private extension CloudIndexedMessage {
    init(_ row: CloudMessageRow, at index: Int) {
        self.init(index: index, msgId: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)
    }
}

private extension CloudJSONValue {
    var fields: [String: CloudJSONValue]? { if case .object(let fields) = self { fields } else { nil } }
    var whole: Int? {
        switch self {
        case .integer(let value): Int(exactly: value)
        case .number(let value): Int(exactly: value.rounded())
        default: nil
        }
    }
}
