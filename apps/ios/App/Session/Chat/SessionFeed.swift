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
        items.append(item)
    }

    mutating func close() {
        guard let work = work() else { return }
        items.append(.work(work))
        pending = []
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
            default: break
            }
        }
        if let handed { ids.insert(handed.id) }
        return ids
    }
}

/// What the page remembers between two of its versions, so that only what changed is worked out again.
nonisolated struct SessionPageMemory {
    private var steps: [String: SessionStep?] = [:]
    /// The ids that groups and cards of helpers go by.
    private(set) var groups: Set<String> = []

    mutating func step(_ row: SessionRow) -> SessionStep? {
        if let step = steps[row.id], let step, step.row == row { return step }
        let step = SessionStepReader.step(row)
        steps[row.id] = step
        return step
    }

    /// Takes over the ids of the page that was just made, and lets go of rows that are no longer in the chat.
    mutating func keep(groups: Set<String>, rows: [SessionRow]) {
        self.groups = groups
        guard steps.count > rows.count else { return }
        let ids = Set(rows.map(\.id))
        steps = steps.filter { ids.contains($0.key) }
    }
}
