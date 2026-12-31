import Foundation
import ZerosCore

/// The steps, words and cards of one chat, or of one helper, put together from top to bottom.
nonisolated struct SessionFeed {
    private(set) var items: [SessionItem] = []
    /// The steps since the last thing that stands in the chat.
    private var pending: [SessionStep] = []
    /// A row's own id that a group or card already goes by.
    private let known: Set<String>
    /// The group that the live line has.
    private var handed: SessionWork?

    init(known: Set<String>) { self.known = known }

    mutating func add(_ step: SessionStep) { pending.append(step) }

    /// What stands in the chat ends the group before it.
    mutating func add(_ item: SessionItem) {
        close()
        if case .line(let next) = item, let name = next.switchName,
           case .line(let last)? = items.last, let previous = last.switchName {
            let joined = String(localized: "\(previous), \(name)")
            let id = known.contains(next.id) && !known.contains(last.id) ? next.id : last.id
            let ids = (last.sourceIDs ?? [last.id]) + [next.id]
            items[items.count - 1] = .line(SessionLine(id: id, text: joined, switchName: joined, sourceIDs: ids))
        } else {
            items.append(item)
        }
    }

    func afterApproval(_ approved: Set<String>) -> Bool {
        guard pending.isEmpty, case .plan(let plan)? = items.last else { return false }
        return plan.isAgentText ? approved.contains(plan.id) : plan.planApproval == true
    }

    /// What the agent shows belongs to its words right before it, so that an answer ends below its last chart.
    mutating func add(shown words: SessionWords) {
        guard pending.isEmpty, case .words(let before)? = items.last, !before.isWriting else { return add(.words(words)) }
        items[items.count - 1] = .words(SessionWords(
            id: before.id, text: [before.text, words.text].filter { !$0.isEmpty }.joined(separator: "\n\n"),
            blocks: before.blocks + words.blocks, turn: before.turn, isAnswer: before.isAnswer, isWriting: false))
    }

    mutating func close() {
        guard let work = work() else { return }
        items.append(.work(work))
        pending = []
    }

    mutating func lastGroup(for turn: String, since start: Int, files: SessionTurnFiles) -> String {
        for index in items[start...].indices.reversed() {
            guard case .work(let work) = items[index] else { continue }
            // The sheet may already be open on the summary when an earlier page supplies its steps.
            guard known.contains(turn) else { return work.id }
            items[index] = .work(SessionWork(id: turn, steps: work.steps, title: work.title))
            return turn
        }
        // A range can include the summary and answer without any of the steps.
        let answer = items[start...].lastIndex { if case .words(let words) = $0 { words.isAnswer } else { false } }
        items.insert(.work(SessionWork(id: turn, steps: [], title: files.title)), at: answer ?? items.endIndex)
        return turn
    }

    /// The steps that wait for your answer stand above the field, so they aren't in the chat yet.
    mutating func leaveOutRunning() { pending.removeAll { $0.state == .running } }

    /// Gives the group to the live line, in place of the chat.
    mutating func hand() -> SessionWork? {
        handed = work()
        pending = []
        return handed
    }

    /// The group as it is now. Its id is its first step's. When older rows come in front of it, it keeps the one it had.
    private func work() -> SessionWork? {
        guard let first = pending.first else { return nil }
        let id = pending.first { known.contains($0.id) }?.id ?? first.id
        return SessionWork(id: id, steps: pending, title: SessionWorkTitle.make(pending))
    }

    /// Helpers that were started one after another share a card. A message to one of them doesn't part them.
    mutating func add(_ helper: SessionHelper) {
        if case .helpers(let card)? = items.last, pending.allSatisfy({ $0.kind == .helper }) {
            let helpers = card.helpers + [helper]
            items[items.count - 1] = .helpers(SessionHelpers(id: id(of: helpers), helpers: helpers))
        } else {
            add(.helpers(SessionHelpers(id: id(of: [helper]), helpers: [helper])))
        }
    }

    private func id(of helpers: [SessionHelper]) -> String { helpers.first { known.contains($0.id) }?.id ?? helpers[0].id }

    /// The ids that its groups and cards go by.
    var used: Set<String> {
        var ids: Set<String> = []
        for item in items {
            switch item {
            case .work(let work): ids.insert(work.id)
            case .helpers(let card): ids.insert(card.id)
            case .line(let line) where line.switchName != nil: ids.insert(line.id)
            default: break
            }
        }
        if let handed { ids.insert(handed.id) }
        return ids
    }
}

/// What the page remembers between two of its versions, so that only what changed is worked out again.
nonisolated struct SessionPageMemory {
    private struct Shown {
        let row: SessionRow
        let blocks: [SessionBlock]?
    }

    private var steps: [String: SessionStep?] = [:]
    private var shown: [String: Shown] = [:]
    /// The ids that groups and cards of helpers go by.
    private(set) var groups: Set<String> = []

    mutating func step(_ row: SessionRow) -> SessionStep? {
        if let step = steps[row.id], let step, step.row == row { return step }
        let step = SessionStepReader.step(row)
        steps[row.id] = step
        return step
    }

    /// The chart or page that a call shows.
    mutating func shown(_ row: SessionRow) -> [SessionBlock]? {
        guard SessionShown.mayShow(row) else { return nil }
        if let known = shown[row.id], known.row == row { return known.blocks }
        let blocks = SessionShown.blocks(row)
        shown[row.id] = Shown(row: row, blocks: blocks)
        return blocks
    }

    /// Takes over the ids of the page that was just made, and lets go of rows that are no longer in the chat.
    mutating func keep(groups: Set<String>, rows: [SessionRow]) {
        self.groups = groups
        guard steps.count + shown.count > rows.count else { return }
        let ids = Set(rows.map(\.id))
        steps = steps.filter { ids.contains($0.key) }
        shown = shown.filter { ids.contains($0.key) }
    }
}
