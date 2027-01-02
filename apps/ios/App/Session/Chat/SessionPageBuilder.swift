import Foundation
import ZerosCore

nonisolated extension SessionPage {
    /// Works the chat out of its rows, oldest first. `blocks` hands back an answer's parts, read once for each text.
    static func make(_ rows: [SessionRow], _ inputs: SessionPageInputs, startsHere: Bool,
                     blocks: (_ id: String, _ text: String) -> [SessionBlock]) -> SessionPage {
        var memory = SessionPageMemory()
        return make(rows, inputs, startsHere: startsHere, memory: &memory, blocks: blocks)
    }

    /// `memory` belongs to one chat. With it, groups keep their ids also when older rows come in front of them.
    static func make(_ rows: [SessionRow], _ inputs: SessionPageInputs, startsHere: Bool, memory: inout SessionPageMemory,
                     blocks: (_ id: String, _ text: String) -> [SessionBlock]) -> SessionPage {
        withoutActuallyEscaping(blocks) { blocks in
            var builder = SessionPageBuilder(rows: SessionRowIndex(rows), inputs: inputs, memory: memory, blocks: blocks)
            var page = builder.build()
            page.startsHere = startsHere
            memory = builder.memory
            memory.keep(groups: builder.groups, rows: rows)
            return page
        }
    }
}

/// Turns rows into what stands in the chat, for the chat itself and in the same way for each of its helpers.
nonisolated struct SessionPageBuilder {
    let rows: SessionRowIndex
    let inputs: SessionPageInputs
    var memory: SessionPageMemory
    let blocks: (String, String) -> [SessionBlock]

    private var page = SessionPage()
    /// The ids that the groups and cards of this page go by.
    private(set) var groups: Set<String> = []
    /// The helpers whose rows are being read, from the outermost on: broken rows could name each other as parents.
    private var opened: Set<String> = []

    init(rows: SessionRowIndex, inputs: SessionPageInputs, memory: SessionPageMemory,
         blocks: @escaping (String, String) -> [SessionBlock]) {
        self.rows = rows
        self.inputs = inputs
        self.memory = memory
        self.blocks = blocks
    }

    /// A list of rows, and what is known about when they were stored.
    private struct Scope {
        let rows: [SessionRow]
        let stretches: [SessionStretch]
        /// The last stretch is worked on now.
        let isWorking: Bool
        /// The helper's prompt, which stands on its page already.
        var prompt: String?
        var isHelper = false
        var startedAt: Int?
    }

    /// One stretch while its rows are read.
    private struct Place {
        let stretch: SessionStretch
        /// It is worked on now.
        let isWorking: Bool
        let answers: SessionAnswers
        /// The row that is being written.
        var writing: Int?
        /// The helpers here that the agent waits for.
        var waitsFor = 0
    }

    mutating func build() -> SessionPage {
        let stretches = SessionStretch.all(rows.top)
        for stretch in stretches {
            guard let id = stretch.turn, let row = rows.top[stretch.rows].first, let turn = SessionTurnReader.turn(row) else { continue }
            page.turns[id] = turn
        }
        let isComing = inputs.working && inputs.delivered.map { id in !rows.top.contains { $0.id == id } } ?? false
        let isWorking = (inputs.working && !isComing) || inputs.waitsForTasks
        var feed = SessionFeed(known: memory.groups)
        let live = read(Scope(rows: rows.top, stretches: stretches, isWorking: isWorking), into: &feed)
        page.items = feed.items
        // Your message has left this phone and isn't in the chat yet: the turn at work is its own.
        page.live = isComing ? SessionLive(text: SessionStepWords.thinking, since: inputs.deliveredAt) : live
        groups.formUnion(feed.used)
        return page
    }

    // MARK: One list of rows

    private mutating func read(_ scope: Scope, into feed: inout SessionFeed) -> SessionLive? {
        var todos = SessionTodoRecord()
        var switches = SessionLineReader.Switches()
        var live: SessionLive?
        for stretch in scope.stretches {
            let firstItem = feed.items.count
            let isWorking = scope.isWorking && stretch == scope.stretches.last
            let isOver = !isWorking || stretch.endedAt != nil || (inputs.waitsForTasks && !scope.isHelper)
            let shown = Set(stretch.rows.filter { memory.shown(scope.rows[$0]) != nil })
            var place = Place(stretch: stretch, isWorking: isWorking,
                              answers: SessionAnswers(scope.rows, in: stretch.rows, isOver: isOver, shown: shown))
            if !scope.isHelper, let line = switches.line(for: stretch, answer: place.answers.last,
                                                       turn: stretch.turn.flatMap({ page.turns[$0] }), in: rows) {
                feed.add(.line(line))
            }
            // While a card waits for you the agent writes nothing: its last words are whole.
            if !isOver, scope.isHelper || !inputs.waitsForYou, let last = stretch.rows.last, isWritten(scope.rows[last]) { place.writing = last }
            for index in stretch.rows { read(scope.rows[index], at: index, of: scope, &place, &todos, into: &feed) }
            if isWorking { live = self.live(scope, place, isOver: isOver, &feed) }
            feed.close()
            if !isWorking, let turn = stretch.turn {
                let rows = scope.rows[stretch.rows]
                let summary = rows.first?.fields["turnSummary"]?.objectValue
                guard summary?["status"]?.text != "running",
                      summary?["files"]?.arrayValue != nil || (place.answers.last != nil && !inputs.partialTurns.contains(turn)),
                      !rows.contains(where: { $0.fields["steeredTurnId"]?.text.map { $0 != turn } == true }),
                      let files = SessionTurnFiles(TurnChangeReader.files(opening: rows.first, rows: rows.dropFirst())) else { continue }
                let group = feed.lastGroup(for: turn, since: firstItem, files: files)
                page.changes[group] = files
            }
        }
        if scope.isWorking, scope.stretches.isEmpty { return SessionLive(text: SessionStepWords.thinking, since: scope.startedAt) }
        return live
    }

    /// The newest row is text that stands in the chat while it is written.
    private func isWritten(_ row: SessionRow) -> Bool {
        row.isAgentText && !row.isNotice && !row.words.isEmpty && (inputs.showsNotes || row.fields["phase"]?.text != "commentary")
    }

    private mutating func read(_ row: SessionRow, at index: Int, of scope: Scope, _ place: inout Place, _ todos: inout SessionTodoRecord,
                               into feed: inout SessionFeed) {
        if row.isHidden || row.kind == "error_notice" { return }
        if row.fields.isEmpty || row.availability == .unavailable { return feed.add(.unknown(id: row.id)) }
        if row.isYours {
            if scope.isHelper, row.words == scope.prompt { return }
            return feed.add(.message(SessionTurnReader.message(row)))
        }
        if !scope.isHelper, place.stretch == scope.stretches.last, let turn = place.stretch.turn {
            if row.isAgentText, row.fields["codexPlanReady"] == .bool(true) { page.planTurns[row.id] = turn }
            if let review = row.output.words("zerosPlanReview"), row.plan != nil { page.planTurns[review] = turn }
            if let ask = SessionStoredAsk(row, opening: scope.rows[place.stretch.rows.lowerBound]) {
                // Like LiveAsk.rank, approvals (including plans) first, oldest first within a kind.
                if page.pendingAsk == nil || (page.pendingAsk?.isQuestion == true && !ask.isQuestion) {
                    page.pendingAsk = ask
                    page.pendingID = row.id
                }
                page.pendingCount += 1
                return
            }
        }
        if let line = SessionLineReader.change(row, afterApproval: feed.afterApproval(inputs.approvedPlans)) {
            return feed.add(.line(line))
        }
        if row.kind == "mode_switch" || row.toolKind == "harness_switch" { return }
        if SessionLineReader.isCompaction(row) {
            // Stop owns the main chat’s running line until the worker settles.
            let working = place.isWorking && (scope.isHelper || !inputs.stopping)
            if let line = SessionLineReader.compaction(row, working: working) { feed.add(.line(line)) }
            return
        }
        switch row.kind {
        case "text" where row.isNotice && !row.isFeedback:
            if let words = SessionStepWords.firstLine(row.words) { feed.add(.note(id: row.id, text: words)) }
        case "text" where row.isAgentText:
            if !scope.isHelper, row.fields["codexPlanReady"] == .bool(true), !row.words.isEmpty {
                if row.id != inputs.waitingPlan { feed.add(.plan(row)) }
                return
            }
            say(row, at: index, place, into: &feed)
        case "text", "thinking":
            guard row.isThought else { return feed.add(.unknown(id: row.id)) }
            think(row, at: index, of: scope, place, into: &feed)
        case "question":
            ask(row, isPast: isPast(index, of: scope), into: &feed)
        case "tool":
            use(row, at: index, of: scope, &place, &todos, into: &feed)
        default:
            feed.add(.unknown(id: row.id))
        }
    }

    /// You wrote something after it, so it doesn't wait for you any more.
    private func isPast(_ index: Int, of scope: Scope) -> Bool { scope.rows[(index + 1)...].contains(where: \.isYours) }

    // MARK: Words and thoughts

    private mutating func say(_ row: SessionRow, at index: Int, _ place: Place, into feed: inout SessionFeed) {
        let text = row.words
        guard !text.isEmpty else { return }
        let isWriting = place.writing == index
        guard !row.isNotice, place.answers.rows.contains(index) || inputs.showsNotes || isWriting else {
            if let step = memory.step(row) { feed.add(step) }
            return
        }
        feed.add(.words(SessionWords(id: row.id, text: text, blocks: blocks(row.id, text), turn: place.stretch.turn,
                                     isAnswer: place.answers.last == index && !place.isWorking && place.stretch.turn != nil,
                                     isWriting: isWriting)))
    }

    private mutating func think(_ row: SessionRow, at index: Int, of scope: Scope, _ place: Place, into feed: inout SessionFeed) {
        let isLast = index == place.stretch.rows.last
        let isRunning = isLast && place.isWorking && row.fields["durationMs"] == nil
        guard !row.words.isEmpty || row.fields["redacted"] == .bool(true) || isRunning, let step = memory.step(row) else { return }
        if isRunning { return feed.add(step.with(state: .running)) }
        // Without the provider's own figure it lasted until the agent's next row.
        guard row.fields["durationMs"]?.milliseconds == nil, let start = row.createdAt, !isLast,
              let next = scope.rows[(index + 1)..<place.stretch.rows.upperBound].first?.createdAt, next > start else {
            return feed.add(step)
        }
        var timed = step.with(title: SessionStepWords.thought(next - start))
        timed.startedAt = start
        timed.endedAt = next
        feed.add(timed)
    }

    // MARK: Questions, plans and tools

    private mutating func ask(_ row: SessionRow, isPast: Bool, into feed: inout SessionFeed) {
        let answers = SessionAnsweredQuestion.all(in: row.fields)
        if !answers.isEmpty { return feed.add(.answered(id: row.id, items: answers)) }
        // While it waits it stands above the field.
        guard isPast, let first = row.fields["questions"]?.arrayValue?.first?.objectValue?.words("prompt", "question"),
              let words = SessionStepWords.firstLine(first) else { return }
        feed.add(.note(id: row.id, text: words))
    }

    private mutating func use(_ row: SessionRow, at index: Int, of scope: Scope, _ place: inout Place, _ todos: inout SessionTodoRecord,
                              into feed: inout SessionFeed) {
        if row.plan != nil {
            if !row.isOpen || isPast(index, of: scope) { feed.add(.plan(row)) }
            return
        }
        if row.toolKind == "question" {
            let answers = SessionAnsweredQuestion.all(in: row.fields)
            if !answers.isEmpty { feed.add(.answered(id: row.id, items: answers)) }
            return
        }
        if row.toolKind == "budget_stop" {
            return feed.add(.note(id: row.id, text: SessionStepWords.firstLine(row.title) ?? String(localized: "Stopped at the budget")))
        }
        if rows.isDouble(row) { return }
        if rows.isHelper(row) {
            if let helper = helper(row, place) {
                if helper.state == .running, !helper.inBackground { place.waitsFor += 1 }
                feed.add(helper)
            }
            return
        }
        if let blocks = memory.shown(row) {
            return feed.add(shown: SessionWords(id: "shown-" + row.id, text: SessionPlainText(blocks).text, blocks: blocks,
                                                turn: place.stretch.turn, isAnswer: false, isWriting: false))
        }
        guard var step = memory.step(row) else { return }
        let task = row.toolKind == "background_task" ? row.input.words("taskId") : nil
        if row.isOpen, place.isWorking || inputs.tasks.contains(where: { $0.id == task }) { step = step.with(state: .running) }
        if let list = todos.take(row) { step.note = list.note }
        feed.add(step)
        if step.kind == .picture, step.state == .done, SessionPictures.isMaking(row) { show(row, place, into: &feed) }
    }

    /// A picture that the agent made stands in the chat, right after the step that made it.
    private mutating func show(_ row: SessionRow, _ place: Place, into feed: inout SessionFeed) {
        let pictures = SessionPictures.all(row)
        guard !pictures.isEmpty else { return }
        feed.add(.words(SessionWords(id: "picture-" + row.id, text: "", blocks: pictures.map(SessionBlock.picture),
                                     turn: place.stretch.turn, isAnswer: false, isWriting: false)))
    }

    // MARK: Helpers

    private mutating func helper(_ row: SessionRow, _ place: Place) -> SessionHelper? {
        guard opened.insert(row.callID).inserted else { return nil }
        defer { opened.remove(row.callID) }
        let standing = SessionHelperStanding(row, record: rows.record(of: row), tasks: inputs.tasks, awaitsTasks: inputs.awaitsTasks, isWorking: place.isWorking,
                                             turnEnded: place.stretch.endedAt != nil)
        let own = rows.children[row.callID] ?? [], task = SessionHelperReader.task(row)
        let startedAt = row.fields["createdAt"]?.milliseconds ?? row.createdAt, isRunning = standing.state == .running
        var scope = Scope(rows: own, stretches: own.isEmpty ? [] : [SessionStretch(rows: own.indices, turn: nil, startedAt: startedAt, endedAt: nil)],
                          isWorking: isRunning)
        scope.prompt = task
        scope.isHelper = true
        scope.startedAt = startedAt
        var feed = SessionFeed(known: memory.groups)
        let live = read(scope, into: &feed)

        // What it brought back is often its own last words.
        let report = SessionHelperReader.report(row)
        if !isRunning, standing.state == .done, !report.isEmpty, !own.contains(where: { $0.isAgentText && $0.words == report }) {
            let id = row.id + "-report"
            feed.add(.words(SessionWords(id: id, text: report, blocks: blocks(id, report), turn: nil, isAnswer: false, isWriting: false)))
        }
        groups.formUnion(feed.used)

        let taskID = SessionHelperReader.taskID(row)
        let line: String? = switch standing.state {
        case .running:
            own.isEmpty ? inputs.tasks.first { $0.id == taskID }?.summary ?? live?.text : live?.text ?? SessionStepWords.thinking
        case .done:
            SessionStepWords.firstLine(report) ?? own.last { $0.isAgentText && !$0.words.isEmpty }.flatMap { SessionStepWords.firstLine($0.words) }
        case .failed:
            SessionStepWords.firstLine(standing.trouble ?? report)
                ?? (row.availability == .missingContent ? nil : String(localized: "It failed and gave no reason"))
        }
        let helper = SessionHelper(id: row.id, name: SessionHelperReader.name(row), task: task, state: standing.state, line: line,
                                   startedAt: startedAt, endedAt: standing.endedAt ?? (isRunning ? nil : own.last?.createdAt),
                                   inBackground: standing.inBackground, taskID: taskID, items: feed.items, live: live)
        page.helpers[row.id] = helper
        return helper
    }

    // MARK: The live line

    /// What the agent does now. The group at work belongs to it, and stands in the chat only when it is closed.
    private func live(_ scope: Scope, _ place: Place, isOver: Bool, _ feed: inout SessionFeed) -> SessionLive? {
        let start = scope.startedAt ?? place.stretch.startedAt
        if isOver {
            guard inputs.waitsForTasks || !inputs.tasks.isEmpty else { return nil }
            return SessionLive(text: SessionStepWords.waitingForTasks, since: start, waits: true)
        }
        let newest = scope.rows[place.stretch.rows].last
        if !scope.isHelper, inputs.waitsForYou || page.pendingAsk != nil || newest.map(waitsForYou) == true {
            feed.leaveOutRunning()
            return nil
        }
        // The line in the chat says it already.
        if let newest, SessionLineReader.isCompaction(newest), newest.isOpen { return nil }
        let rows = scope.rows[place.stretch.rows]
        if !scope.isHelper, let last = rows.last(where: { !$0.isYours }),
           last.kind == "error_notice", last.fields["code"]?.text == "api_retry",
           last.fields["parentToolId"]?.text == nil,
           (rows.first?.fields["turnSummary"]?.objectValue?["status"]?.text ?? "running") == "running" {
            return SessionLive(text: String(localized: "Reconnecting the agent…"), since: last.createdAt, work: feed.hand(), waits: true)
        }
        if place.writing != nil { return SessionLive(text: SessionStepWords.writing, since: start) }
        let work = feed.hand()
        // A command that was sent to the background goes on beside the agent's own steps.
        if let running = work?.steps.last(where: { $0.state == .running && $0.row.toolKind != "background_task" }) {
            return SessionLive(text: running.doing, since: work?.startedAt ?? start, work: work)
        }
        if place.waitsFor > 0 {
            return SessionLive(text: SessionStepWords.waiting(helpers: place.waitsFor), since: start, work: work)
        }
        return SessionLive(text: SessionStepWords.thinking, since: work?.startedAt ?? start, work: work)
    }

    /// A question or a plan that still waits for you: its card stands above the field.
    private func waitsForYou(_ row: SessionRow) -> Bool {
        if row.kind == "question" { return SessionAnsweredQuestion.all(in: row.fields).isEmpty }
        return row.isOpen && (row.plan != nil || row.toolKind == "question")
    }
}
