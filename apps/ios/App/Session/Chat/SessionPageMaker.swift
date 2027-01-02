import Foundation
import ZerosCore

/// Makes the page away from the screen, and keeps what it read: a row whose text is the same isn't read again, and while an
/// answer is written only its own Markdown is.
actor SessionPageMaker {
    private struct Held {
        let kind: String
        let payload: String
        let row: SessionRow
    }

    private struct Parsed {
        let text: String
        let blocks: [SessionBlock]
    }

    private var rows: [String: Held] = [:]
    private var parsed: [String: Parsed] = [:]
    private var memory = SessionPageMemory()
    /// How many rows and texts were read, for the tests.
    private(set) var reads = 0
    private(set) var parses = 0

    func make(_ snapshot: TranscriptSnapshot, _ inputs: SessionPageInputs) -> SessionPage {
        var inputs = inputs
        let rows = read(snapshot, partial: &inputs.partialTurns)
        let before = parsed
        var after: [String: Parsed] = [:], count = 0
        let page = SessionPage.make(rows, inputs, startsHere: snapshot.messageCount == 0 || snapshot.rows[0] != nil, memory: &memory) { id, text in
            var held = before[id]
            if held?.text != text {
                held = Parsed(text: text, blocks: SessionBlock.parse(text))
                count += 1
            }
            after[id] = held
            return held?.blocks ?? []
        }
        // Words that aren't on the page now can be again, when the messages in between are shown.
        parsed.merge(after) { $1 }
        parses += count
        return page
    }

    /// The loaded rows in their order. A page of older rows can begin in the middle of a turn: the message that opened it
    /// comes with it, without a place of its own.
    private func read(_ snapshot: TranscriptSnapshot, partial: inout Set<String>) -> [SessionRow] {
        let ids = Set(snapshot.rows.values.map(\.msgId))
        var next: [String: Held] = [:], all: [SessionRow] = []
        next.reserveCapacity(ids.count)
        all.reserveCapacity(ids.count)
        func add(_ id: String, _ kind: String, _ payload: String, _ createdAt: Int, permission: String? = nil) {
            guard next[id] == nil else { return }
            let availability = snapshot.availability[id] ?? .available
            var held = rows[id]
            if held?.payload != payload || held?.kind != kind || held?.row.permission != permission || held?.row.availability != availability {
                let row = SessionRow(id: id, kind: kind, payload: payload, createdAt: createdAt, permission: permission,
                                     availability: availability)
                held = Held(kind: kind, payload: payload, row: row)
                reads += 1
            }
            guard let held else { return }
            next[id] = held
            all.append(held.row)
        }
        for index in snapshot.rows.keys.sorted() {
            guard let row = snapshot.rows[index] else { continue }
            if let opening = snapshot.turnOpenings[index], !ids.contains(opening.msgId) {
                partial.insert(opening.msgId)
                add(opening.msgId, opening.kind, opening.payload, opening.createdAt)
            }
            add(row.msgId, row.kind, row.payload, row.createdAt, permission: row.permission?.state)
        }
        if next.count < rows.count { parsed = parsed.filter { next[$0.key] != nil || $0.key.hasSuffix("-report") } }
        rows = next
        return all
    }
}
