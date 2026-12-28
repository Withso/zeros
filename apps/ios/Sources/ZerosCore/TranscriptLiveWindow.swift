import Foundation

/// The newest rows of a chat as its running workspace has them. An answer that is being written stands here while it grows,
/// seconds before the history has it.
public struct TranscriptLiveWindow: Equatable, Sendable {
    /// How many rows are asked for. What is older comes from the history.
    public static let limit = 40

    private(set) var rows: [CloudMessageRow]
    /// The message that opened the turn, when the window begins in the middle of it.
    let opening: CloudMessageRow?
    private var feed: Feed
    public var userRevision: Int? { feed.userRevision }
    fileprivate var historyRevision: Int { feed.historyRevision }

    /// Rows kept only to bridge a moving window to history.
    private var retained: Int

    /// One last contiguous window when reconnecting skips over every ID that was on screen.
    fileprivate struct Previous: Equatable, Sendable {
        let rows: [CloudMessageRow]
        let opening: CloudMessageRow?
    }
    fileprivate var previous: Previous?

    /// What to ask `messages.window` with.
    public static func request(_ chatID: String) -> [String: CloudJSONValue] {
        ["chatId": .string(chatID), "limit": .integer(Int64(limit))]
    }

    /// The result of `messages.window`. Nil when the workspace doesn't number its changes, so nothing could follow.
    public init?(_ result: CloudJSONValue, after previous: Self? = nil, history: TranscriptSnapshot? = nil) {
        guard let fields = result.fields, let feed = Feed(fields), case .array(let messages)? = fields["messages"] else { return nil }
        // A restart resets the feed's sequence. The revision of an edit survives it.
        if let last = previous?.feed {
            guard feed.historyRevision >= last.historyRevision, feed.epoch != last.epoch || feed.sequence >= last.sequence else { return nil }
        }
        let rows = messages.compactMap(CloudMessageRow.init)
        guard rows.count == messages.count else { return nil }
        self.init(rows: rows, opening: fields["turnOpening"].flatMap(CloudMessageRow.init), feed: feed, after: previous, history: history)
    }

    private init?(rows: [CloudMessageRow], opening: CloudMessageRow?, feed: Feed, after previous: Self?, history: TranscriptSnapshot?) {
        let ids = Set(rows.map(\.msgId))
        guard ids.count == rows.count else { return nil }
        self.feed = feed
        self.opening = opening
        guard let previous, feed.historyRevision == previous.historyRevision else {
            self.rows = rows
            retained = 0
            return
        }
        // History can join the current window between two live reads. At the next gap retain the
        // window that was actually visible, even if no live change retired the earlier bridge.
        if previous.rows.contains(where: { ids.contains($0.msgId) }) {
            self.previous = previous.previous
        } else {
            let visible = previous.anchored(to: history)
            self.previous = visible.previous ?? Previous(rows: visible.rows, opening: visible.opening)
        }
        // The worker drops whole turns from the front. Keep the overlap connected until history catches up.
        if let first = rows.first,
           let start = previous.rows.firstIndex(where: { $0.msgId == first.msgId }), start > 0,
           !previous.rows[..<start].contains(where: { ids.contains($0.msgId) }) {
            self.rows = Array(previous.rows[..<start]) + rows
            retained = start
        } else {
            self.rows = rows
            retained = 0
        }
    }

    /// Drop the bridge only once a saved row joins the new window. Keep rows before the loaded page.
    public func anchored(to history: TranscriptSnapshot?) -> Self {
        guard let history, previous != nil || retained > 0 else { return self }
        var next = self
        let saved = Set(history.rows.values.map(\.msgId))
        if rows.contains(where: { saved.contains($0.msgId) }) { next.previous = nil }
        // Leave one shared ID when the saved page ends inside the bridge.
        let shared = rows.prefix(retained + 1).prefix { saved.contains($0.msgId) }.count
        let drop = max(0, shared - 1)
        next.rows.removeFirst(drop)
        next.retained -= drop
        return next
    }

    /// What to ask `messages.changes` with.
    public func changes(_ chatID: String) -> [String: CloudJSONValue] {
        Self.request(chatID).merging(["epoch": .string(feed.epoch), "after": .integer(Int64(feed.sequence))]) { $1 }
    }

    /// The window with the result of `messages.changes` in it, or nil when the whole window has to be read again: rows were
    /// removed, the workspace started anew, or a row is missing.
    public func taking(_ result: CloudJSONValue, history: TranscriptSnapshot? = nil) -> Self? {
        guard let fields = result.fields, fields["reset"] != .bool(true), let feed = Feed(fields),
              feed.epoch == self.feed.epoch, feed.sequence >= self.feed.sequence, feed.historyRevision == historyRevision else { return nil }
        if fields["unchanged"] == .bool(true) {
            var next = self
            next.feed = feed
            return next
        }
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
        return Self(rows: next, opening: opens, feed: feed, after: self, history: history)
    }

    private struct Feed: Equatable, Sendable {
        let epoch: String
        let sequence: Int
        let historyRevision: Int
        let userRevision: Int?

        init?(_ result: [String: CloudJSONValue]) {
            guard let fields = result["messageFeed"]?.fields, case .string(let epoch)? = fields["epoch"],
                  let sequence = fields["sequence"]?.whole else { return nil }
            self.epoch = epoch
            self.sequence = sequence
            userRevision = result["userRevision"]?.whole
            historyRevision = result["historyState"]?.fields?["revision"]?.whole ?? 0
        }
    }
}

public extension TranscriptSnapshot {
    /// A connection change affects which copy of a row is newer, never which indices are visible.
    func showing(_ live: TranscriptLiveWindow, isHeard: Bool = true) -> TranscriptSnapshot {
        let edit = historyState?.revision ?? 0
        guard edit <= live.historyRevision else { return self }
        let sameEdit = edit == live.historyRevision
        let base = live.previous.map {
            joining($0.rows, opening: $0.opening, sameEdit: sameEdit, heard: false)
        } ?? self
        return base.joining(live.rows, opening: live.opening, sameEdit: sameEdit, heard: isHeard)
    }

    private func joining(_ incoming: [CloudMessageRow], opening: CloudMessageRow?, sameEdit: Bool, heard: Bool) -> TranscriptSnapshot {
        let places = Dictionary(uniqueKeysWithValues: incoming.enumerated().map { ($1.msgId, $0) })
        let join = rows.values.lazy.filter { places[$0.msgId] != nil }.max { $0.index < $1.index }
        let start: Int
        if let join, let place = places[join.msgId] {
            start = join.index - place
        } else if messageCount == 0 || !sameEdit, opening == nil, incoming.count < TranscriptLiveWindow.limit {
            // A complete replacement can change the very first ID. At the limit the worker may
            // have omitted whole turns without returning a separate turn opening.
            start = 0
        } else {
            return self
        }
        guard start >= 0 else { return self }
        // The saved page can begin inside a long live turn and end after it. Keep both sides of the overlap.
        let end = start + incoming.count
        let savedContinues = sameEdit && end < messageCount && join?.msgId == incoming.last?.msgId
        var merged = rows.filter { ($0.key < start || (savedContinues && $0.key >= end)) && places[$0.value.msgId] == nil }
        for (place, row) in incoming.enumerated() {
            let index = start + place
            if sameEdit, let saved = rows[index], saved.msgId == row.msgId,
               Self.prefersSaved(saved, to: row, heard: heard && !savedContinues) {
                merged[index] = saved
            } else {
                merged[index] = CloudIndexedMessage(row, at: index)
            }
        }
        var openings = savedContinues ? turnOpenings : turnOpenings.filter { $0.key < start }
        if merged[start - 1] == nil {
            if let opening, places[opening.msgId] == nil { openings[start] = opening }
            else { openings[start] = turnOpenings[start] }
        }
        return TranscriptSnapshot(revision: revision, messageCount: savedContinues ? messageCount : end, rows: merged,
                                  historyState: historyState, turnOpenings: openings)
    }

    /// The chat without a message and what came after it.
    func ending(before id: String) -> TranscriptSnapshot {
        guard let end = rows.first(where: { $0.value.msgId == id })?.key else { return self }
        return TranscriptSnapshot(revision: revision, messageCount: end, rows: rows.filter { $0.key < end }, historyState: historyState,
                                  turnOpenings: turnOpenings.filter { $0.key < end })
    }

    /// A withdrawal wins over its old words. Without a newer timestamp, only a continuation of the
    /// same unfinished sentence shows that the history is behind a disconnected feed.
    private static func prefersSaved(_ saved: CloudIndexedMessage, to row: CloudMessageRow, heard: Bool) -> Bool {
        if saved.payload == row.payload && saved.kind == row.kind { return true }
        guard let read = try? JSONDecoder().decode(Content.self, from: Data(saved.payload.utf8)),
              let written = try? JSONDecoder().decode(Content.self, from: Data(row.payload.utf8)) else { return !heard }
        if read.retracted == true || read.resultRetracted == true { return true }
        if written.retracted == true || written.resultRetracted == true { return false }
        let savedTime = read.updatedAt ?? Double(saved.createdAt)
        let liveTime = written.updatedAt ?? Double(row.createdAt)
        if savedTime != liveTime { return savedTime > liveTime }
        if heard { return false }
        if row.kind == "tool" {
            return read.status == "completed" || read.status == "failed" || (written.status != "completed" && written.status != "failed")
        }
        guard let old = read.text, !old.isEmpty, let new = written.text, read.role == written.role else { return true }
        return old == new || !new.hasPrefix(old)
    }

    private struct Content: Decodable {
        let role: String?
        let text: String?
        let status: String?
        let updatedAt: Double?
        let retracted: Bool?
        let resultRetracted: Bool?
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
