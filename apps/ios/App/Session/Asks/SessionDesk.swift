import Foundation
import Observation
import ZerosCore

/// What stands above the message field of one chat, and what its buttons do: the agent's questions, approvals and plans,
/// a Stop without an answer, what went wrong, and the messages that wait. The views only draw it.
@MainActor @Observable
final class SessionDesk {
    /// What the screen around it does for the cards.
    struct Hooks {
        var canWrite: (@MainActor () -> Bool)?
        var page: @MainActor () -> SessionPage? = { nil }
        var ownsPlan: @MainActor (String) -> Bool = { _ in false }
        /// A short notice at the top.
        var say: @MainActor (String) -> Void = { _ in }
        /// Puts words and files back into the message field.
        var restore: @MainActor (String, [PromptAttachment]) -> Void = { _, _ in }
        /// Empties the message field.
        var clear: @MainActor () -> Void = {}
        /// Opens a waiting message in the field to change it. `ChatSender.editing` names it until it is kept or left.
        var edit: @MainActor (CloudPromptRequest) -> Void = { _ in }
        /// Opens a new chat of this workspace with this message sent in it. Nil where none can be started.
        var continueInNewChat: @MainActor () -> Void = {}
        var newChat: (@MainActor (SendContent, SendOptions, @escaping @MainActor () -> Void) -> Void)?
        var retryInNewChat: (@MainActor (SendContent, SendOptions) async -> Bool)?
        var sendEdit: @MainActor (AgentChoice) -> Void = { _ in }
        var moveToNewChat: (@MainActor (String, SendContent, SendOptions) async -> Void)?
        /// Opens a web page.
        var open: @MainActor (URL) -> Void = { _ in }
        /// Puts the keyboard away and shows the cards whole, whatever stands in the field.
        var fold: @MainActor () -> Void = {}
    }

    let store: ChatStore
    let workspaces: WorkspaceStore
    @ObservationIgnored var hooks = Hooks()
    /// Cards you put away, by id.
    private var closed: Set<String> = []
    let hints: SessionCardHints
    private var namedCreator: (id: String, name: String?)?
    private var interruption: SessionTrouble?
    /// What the button of the trouble's card asked for is under way.
    private(set) var acting = false
    /// The waiting message whose retry first starts the workspace again.
    private(set) var starting: String?
    /// The message you could not send because the iPhone couldn't keep it; the closure sends it again.
    private var unsaved: Unsaved?
    /// Words that go to the agent once it has your answer to the plan before them, by the plan's ask.
    @ObservationIgnored private var notes: [String: String] = [:]
    /// Asks whose note is being saved and that have not ended meanwhile.
    @ObservationIgnored private var saving: Set<String> = []
    @ObservationIgnored private let requests: any SessionTroubleRequests

    init(store: ChatStore, workspaces: WorkspaceStore, requests: any SessionTroubleRequests, settings: UserDefaults? = nil) {
        self.store = store
        self.workspaces = workspaces
        self.requests = requests
        hints = SessionCardHints(store.key, settings: settings ?? .standard)
        if let settings { store.planDecisions = SessionPlanDecisions(store.key, settings: settings) }
        // Older phones kept rejections and handoffs together. Keep them closed without assigning a decision.
        closed = Set((settings ?? .standard).stringArray(forKey: "session.closedPlans") ?? [])
        closed.formUnion(hints.closedTools)
        store.sender.pausesAfterError = true
        store.sender.sayStop = { [weak self] in self?.hooks.say(SessionStopNotice($0).text) }
        // The chat may be left before the workspace has taken the answer; its words still have to go.
        store.asks.says = { [weak store, weak workspaces, weak self] text in
            guard let store else { return }
            let options = Self.options(store, workspaces) ?? SendOptions(continuing: store.metadata)
            Task {
                do { try await store.sender.send(SendContent(text: text), options: options, joins: true, waits: true) } catch { self?.hooks.restore(text, []) }
            }
        }
        store.asks.ended = { [weak self] in self?.ended($0) }
        store.asks.mayAnswer = { [weak self] in self?.canAnswer($0) == true }
    }

    var key: ChatCacheKey.Workspace { store.key.workspace }
    var sender: ChatSender { store.sender }
    var asks: LiveAskConnection { store.asks }
    /// The words in the field.
    var words: String { store.composer.text.sent }
    var planNote: String { store.composer.isLeaving ? "" : words }

    // MARK: The chat around it

    /// The same rights as the message field, including the chat and the seat.
    var canAct: Bool { hooks.canWrite?() ?? workspaces.canStartSession(in: key) }

    private var snapshot: TranscriptSnapshot? { read().snapshot }

    private var agentOptions: CloudAgentOptions? {
        if case .options(let options) = workspaces.agentOptions(key)?.value { return options }
        return nil
    }

    private static func options(_ store: ChatStore, _ workspaces: WorkspaceStore?) -> SendOptions? {
        store.sendOptions(workspaces?.agentOptions(store.key.workspace)?.value)
    }

    /// What the next message runs with.
    private var options: SendOptions? { Self.options(store, workspaces) }

    /// The agent to listen to, while it may ask something or a card needs the open session. Nil when there is nothing to
    /// listen for.
    var listening: String? {
        guard canAct, let agent = store.savedAgent else { return nil }
        let running = sender.shownLive == .working || sender.shownLive == .waiting
        return running || read().asksQuestion || compactingTurn != nil ? agent : nil
    }

    /// A session loaded while the agent was working could not compact yet. Ask again for the ended turn.
    var compactingTurn: String? {
        guard let card = trouble, card.kind == .tooLong || card.kind == .noRoom else { return nil }
        return card.id
    }

    /// The server took a message of yours that the chat doesn't show yet: what stands last in it is of an older turn.
    private var isBehind: Bool {
        guard let id = sender.newest else { return false }
        return snapshot?.rows.values.contains { $0.msgId == id } != true
    }

    /// Your messages the chat draws before it has them.
    var outgoing: [OutgoingMessage] {
        let shown = Set(snapshot?.rows.values.map(\.msgId) ?? [])
        return SendQueueFace.outgoing(sender.queue, surroundings).filter { !shown.contains($0.id) }
    }

    private var surroundings: SendQueueFace.Surroundings {
        let delivered = sender.queue.delivered?.id
        let inChat = delivered.map { id in snapshot?.rows.values.contains { $0.msgId == id } == true } ?? false
        let state = workspaces.document(key)?.state
        return sender.surroundings(inChat: inChat, running: state == nil || state == .known(.running),
                                   canChooseAgent: store.savedAgent == nil)
    }

    // MARK: Which cards

    /// What has something to show. The dock knows the order, and how many stand there at once.
    var shown: Set<SessionDockPlan.Slot> {
        var shown: Set<SessionDockPlan.Slot> = []
        if hasAsk { shown.insert(.ask) }
        if asksAboutStop {
            shown.insert(.error)
        } else if let trouble {
            if case .planUsage = trouble.kind {
                if planUsage != nil { shown.insert(.limit) }
            } else {
                shown.insert(.error)
            }
        } else if hints.warning != nil, planUsage != nil {
            shown.insert(.limit)
        }
        // Nothing goes while you change a waiting message; the field is all there is of the queue then.
        if queue != nil, sender.editing == nil { shown.insert(.queue) }
        return shown
    }

    /// A Stop has no answer. It stands before what went wrong: the turn may still run.
    var asksAboutStop: Bool {
        if case .unconfirmed = sender.stop { true } else { sender.stop == .lookupFailed || sender.checkingStop }
    }

    var stopCardTitle: String {
        sender.stop == .lookupFailed ? SessionStopNotice.notSent.text : SessionStopCard.title
    }

    // MARK: Questions, approvals and plans

    struct Plan: Equatable {
        enum Source: Equatable {
            /// The agent waits for the answer now.
            case live(LiveApproval)
            /// The turn ended before you answered; the answer goes as a message of its own.
            case parked(String)
            /// Codex ends its turn with the plan, and a message tells it to go ahead.
            case written(String)
        }

        let plan: SessionPlan
        let source: Source
    }

    enum Front: Equatable {
        case question(LiveQuestion)
        /// A tool wants you on a web page: the question's one answer opens it.
        case page(LiveQuestion, LiveQuestion.Option, URL)
        case approval(LiveApproval)
        case plan(Plan)
    }

    private var sharedTurn: Bool { workspaces.document(key)?.teamWriting == 1 }

    private func canAnswer(_ ask: LiveAsk) -> Bool {
        guard canAct else { return false }
        guard sharedTurn else { return true }
        return asks.session?.canAnswer(ask, as: key.account.accountID) == true
    }

    private func canReview(_ plan: Plan) -> Bool {
        guard canAct else { return false }
        switch plan.source {
        case .live(let approval): return canAnswer(.approval(approval))
        case .parked(let id), .written(let id): return !sharedTurn || hooks.ownsPlan(id)
        }
    }

    /// A shared writer gets the same request over the socket, sometimes before knowing whose turn it is.
    var readOnlyAsk: SessionStoredAsk? {
        if canAct {
            if let ask = asks.waiting.first { return canAnswer(ask) ? nil : SessionStoredAsk(ask) }
        } else if let stored = hooks.page()?.pendingAsk { return stored }
        guard let plan = setAside, !canReview(plan) else { return nil }
        return .plan(plan.plan)
    }

    var hasAsk: Bool { front != nil || readOnlyAsk != nil }

    /// A written plan ends its turn. Another writer can move on with a message even if its author put it away locally.
    var blocksWriting: Bool {
        guard readOnlyAsk != nil else { return false }
        if canAct, asks.waiting.isEmpty, case .written = setAside?.source { return false }
        return true
    }

    var announcedAsk: Front? {
        if canAct, let ask = asks.waiting.first { return Self.front(ask) }
        if !canAct, hooks.page()?.pendingAsk != nil { return nil }
        return setAside.map(Front.plan)
    }

    /// The one you can answer now.
    var front: Front? {
        guard canAct else { return nil }
        if let ask = asks.waiting.first { return canAnswer(ask) ? Self.front(ask) : nil }
        guard let plan = setAside, canReview(plan) else { return nil }
        return .plan(plan)
    }

    /// "1 of 2", when more wait.
    var place: String? {
        let count = canAct ? asks.waiting.count : hooks.page()?.pendingCount ?? 0
        return count > 1 ? SessionQuestionWords.counter(0, of: count) : nil
    }

    var state: LiveAskSession.AnswerState? {
        guard let ask = asks.waiting.first, canAnswer(ask) else { return nil }
        return asks.state(of: ask)
    }

    /// While you write the front card is small, also when its answer is on its way. One that didn't arrive needs all of it.
    var mayFold: Bool { state == nil || state == .sending }

    static func front(_ ask: LiveAsk) -> Front {
        switch ask {
        case .question(let question):
            if question.items.count == 1, let item = question.items.first,
               let option = item.options.first(where: { $0.opens != nil }), let url = option.opens {
                return .page(question, option, url)
            }
            return .question(question)
        case .approval(let approval):
            if let plan = approval.plan { return .plan(Plan(plan: SessionPlan(markdown: plan), source: .live(approval))) }
            return .approval(approval)
        }
    }

    /// A plan that waits though its turn is over.
    private var setAside: Plan? {
        guard !isBehind, !sender.atWork, outgoing.isEmpty, !sender.submitting else { return nil }
        if let plan = read().parkedPlan {
            guard let review = plan.reviewID, !sender.queue.entries.contains(where: { $0.state == .waiting }) else { return nil }
            return Plan(plan: SessionPlan(markdown: plan.text), source: .parked(review))
        }
        guard let written = read().written, !closed.contains("plan-\(store.key.chatID)-\(written.id)"),
              !store.planDecisions.closed(written.id),
              sender.queue.entries.isEmpty else { return nil }
        return Plan(plan: SessionPlan(markdown: written.markdown), source: .written(written.id))
    }

    var waitingPlanID: String? {
        guard case .plan(let plan) = announcedAsk, case .written(let id) = plan.source else { return nil }
        return id
    }

    func draft(for question: LiveQuestion) -> LiveAskDraft { asks.kept(for: question) }

    func keep(_ draft: LiveAskDraft, for question: LiveQuestion) { asks.keep(draft, for: question) }

    func send(_ answers: [LiveAnswer], to question: LiveQuestion) {
        guard canAct else { return }
        asks.answer(.answer(question, answers))
    }

    func leave(_ question: LiveQuestion, _ how: SessionQuestionLeave) {
        guard canAct else { return }
        asks.answer(how == .decline ? .decline(question) : .dismiss(question))
    }

    func open(_ option: LiveQuestion.Option, at page: URL, of question: LiveQuestion) {
        guard canAnswer(.question(question)) else { return }
        hooks.open(page)
        guard let item = question.items.first else { return }
        send([LiveAnswer(questionId: item.id, selectedOptionIds: [option.id])], to: question)
    }

    func choose(_ choice: SessionApprovalChoice, for approval: LiveApproval) {
        guard canAct else { return }
        switch choice {
        case .option(let option): asks.answer(.approve(approval, optionId: option.id))
        case .chat: asks.allowForChat(approval)
        }
    }

    func again() { if canAct, let ask = asks.waiting.first { asks.answerAgain(ask) } }

    /// The row of the call an approval is about, as the history has it.
    func row(of approval: LiveApproval) -> [String: CloudJSONValue]? {
        guard let id = approval.call.id, let rows = snapshot?.rows else { return nil }
        // Near the end, where the agent is now.
        for index in rows.keys.sorted(by: >).prefix(40) {
            guard let row = rows[index], row.kind == "tool", row.payload.contains(id),
                  let fields = (try? JSONDecoder().decode(CloudJSONValue.self, from: Data(row.payload.utf8)))?.objectValue,
                  fields["toolCallId"] == .string(id) else { continue }
            return fields
        }
        return nil
    }

    /// The name of the folder the agent works in.
    var folder: String? {
        guard let row = workspaces.document(key) else { return nil }
        let path = row.checkoutFolder ?? row.folder ?? row.repository
        return path.split(separator: "/").last.map(String.init)
    }

    // MARK: A plan's answer

    func approveFromField(_ plan: Plan) {
        guard front == .plan(plan) else { return }
        let note = planNote
        if !store.composer.isLeaving { hooks.clear() }
        answer(plan, .approve, note: note)
    }

    /// `note`: words from the field that go along with a yes.
    func answer(_ plan: Plan, _ answer: SessionPlanAnswer, note: String? = nil) {
        let note = note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // A late second tap, on a card that is fading away.
        guard front == .plan(plan) else { return giveBack(note) }
        if answer == .approve { leavePlanMode() }
        switch plan.source {
        case .live(let approval):
            guard let option = answer == .approve ? approval.allowOnce ?? approval.lasting.first(where: { $0.kind != .rejectAlways })
                    : approval.deny ?? approval.lasting.first(where: { $0.kind == .rejectAlways }) else { return }
            if !note.isEmpty { follow(LiveAsk.approval(approval).id, note) }
            asks.answer(.approve(approval, optionId: option.id))
        case .parked(let id):
            let words = answer == .approve ? String(localized: "Approved the plan") : String(localized: "Rejected the plan")
            say([(SendContent(text: words), .plan(id, answer == .approve ? .approve : .reject))]
                + (note.isEmpty ? [] : [(SendContent(text: note), options)]), note: note)
        case .written(let id):
            guard answer == .approve else { return store.planDecisions.keep(.rejected, for: id) }
            let content = note.isEmpty ? SendContent(text: SessionPlan.goAhead)
                : SendContent(text: note).continued(SessionPlan.goAhead + "\n\n", shown: note)
            say([(content, options)], note: note, approving: id)
        }
    }

    /// Sends these one after the other; when the phone can't keep them, your words come back into the field.
    private func say(_ messages: [(content: SendContent, options: SendOptions?)], note: String, approving plan: String? = nil) {
        Task {
            do {
                for message in messages {
                    let id = try await sender.send(message.content, options: message.options ?? SendOptions(continuing: store.metadata))
                    if let plan {
                        store.planDecisions.keep(.sending(id), for: plan)
                        if sender.newest == id { store.planDecisions.accepted(id) }
                    }
                }
            } catch SendError.inProgress {
                giveBack(note)
            } catch {
                hooks.say(String(localized: "iPhone is full, not saved"))
                giveBack(note)
            }
        }
    }

    private func giveBack(_ note: String) { if !note.isEmpty { hooks.restore(note, []) } }

    /// The note is a waiting message at once, so nothing can lose it; it joins the agent when the plan is answered.
    private func follow(_ ask: String, _ note: String) {
        let options = options ?? SendOptions(continuing: store.metadata)
        saving.insert(ask)
        Task {
            do {
                let id = try await sender.send(SendContent(text: note), options: options, waits: true)
                // Answered while the note was being saved: it goes now.
                if saving.remove(ask) != nil { notes[ask] = id } else if sender.canSteer { await sender.sendNow(id) }
            } catch {
                saving.remove(ask)
                hooks.restore(note, [])
            }
        }
    }

    /// After a yes the next messages do the work instead of planning again.
    private func leavePlanMode() { if let choice = working { store.picked = choice } }

    /// What this chat runs with, in a mode that does the work. Nil when it isn't planning.
    private var working: AgentChoice? {
        guard let options = agentOptions, var choice = choice(of: options),
              choice.permissionMode == CloudPromptPermissionMode.plan.rawValue,
              let mode = options.permissionModes.first(where: { $0.id != choice.permissionMode }) else { return nil }
        choice.permissionMode = mode.id
        return choice
    }

    private func choice(of options: CloudAgentOptions) -> AgentChoice? {
        options.requested(store.picked ?? store.lastRun, keeping: store.savedAgent)
    }

    var implementationOptions: SendOptions {
        working.flatMap { SendOptions($0) } ?? options ?? SendOptions(continuing: store.metadata)
    }

    /// Hands the plan to a new chat; nil where none can be started.
    var newChat: ((Plan) -> Void)? {
        guard let start = hooks.newChat else { return nil }
        return { [weak self] plan in
            guard let self, front == .plan(plan) else { return }
            start(plan.plan.handoff(), implementationOptions) { [store] in
                if case .written(let id) = plan.source { store.planDecisions.keep(.handedOff, for: id) }
            }
        }
    }

    // MARK: Words from the field

    /// What the empty field asks for: nil for its usual words, which also stand under a question until you write and as
    /// soon as your answer is on its way.
    func placeholder(writing: Bool) -> String? {
        guard takesWords, sender.editing == nil, state != .sending else { return nil }
        guard case .question(let question) = front else { return String(localized: "Say what to change") }
        let page = SessionQuestionWords.page(draft(for: question), of: question)
        return writing || question.items[page].options.isEmpty ? String(localized: "Your answer") : nil
    }

    /// Whether what stands in the field answers the front card.
    var takesWords: Bool {
        switch front {
        case .question(let question): Self.takesWords(question, draft(for: question))
        case .plan(let plan): if case .live = plan.source { true } else { false }
        case .page, .approval, nil: false
        }
    }

    /// What the words in the field would answer now: a plan, or one page of a question. A message that waits for its files
    /// is an answer only to what stood there when you tapped Send.
    var answering: String? {
        guard takesWords, sender.editing == nil, state != .sending else { return nil }
        switch front {
        case .question(let question):
            return "\(LiveAsk.question(question).id) \(SessionQuestionWords.page(draft(for: question), of: question))"
        case .plan(let plan): if case .live(let approval) = plan.source { return LiveAsk.approval(approval).id }
        case .page, .approval, nil: break
        }
        return nil
    }

    private static func takesWords(_ question: LiveQuestion, _ draft: LiveAskDraft) -> Bool {
        let page = SessionQuestionWords.page(draft, of: question)
        guard !question.isForm, question.items.indices.contains(page) else { return false }
        return question.items[page].allowOther && !question.items[page].secret
    }

    /// Send asks this first. True means the words were the answer to the card above, and the field can be cleared; false
    /// means they are an ordinary message. `files`: what goes with them, which no answer can carry; it follows right behind.
    func take(_ text: String, files: SendContent? = nil, fileOptions: SendOptions? = nil) -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, answering != nil else { return false }
        switch front {
        case .question(let question):
            var draft = draft(for: question)
            let page = SessionQuestionWords.page(draft, of: question)
            draft.write(text, for: question.items[page])
            if page < question.items.count - 1 {
                draft.page = page + 1
                keep(draft, for: question)
            } else if let answers = draft.answers(to: question) {
                keep(draft, for: question)
                send(answers, to: question)
            } else {
                // One before it has no answer yet: it comes back.
                draft.page = question.items.firstIndex { draft.answer(to: $0) == nil } ?? page
                keep(draft, for: question)
            }
        case .plan(let plan):
            // No as it stands: the agent goes on planning with your words.
            answer(plan, .reject, note: text)
        case .page, .approval, nil: return false
        }
        if let files { follow(files, with: fileOptions ?? options ?? SendOptions(continuing: store.metadata)) }
        return true
    }

    private func follow(_ files: SendContent, with options: SendOptions) {
        Task {
            // The card keeps them until they are sent.
            do { try await sender.send(files, options: options, joins: true, waits: true) } catch {
                couldNotSave(inField: false) { [weak self] in self?.follow(files, with: options) }
            }
        }
    }

    private func ended(_ ending: LiveAskSession.Ending) {
        saving.remove(ending.ask.id)
        if let note = notes.removeValue(forKey: ending.ask.id), sender.canSteer { Task { await sender.sendNow(note) } }
        announce(ending.how)
        guard case .question(let question) = ending.ask else { return }
        let written = asks.unsentWords(question, ending: ending)
        guard !written.isEmpty else { return }
        let answer = written.joined(separator: "\n")
        let composer = store.composer
        if composer.text.isBlank {
            hooks.restore(answer, [])
        } else {
            composer.text = ComposerText(composer.text.parts + [.words("\n\n" + answer)])
        }
    }

    func announce(_ ending: LiveAskSession.Ending.How) {
        switch ending {
        case .answeredElsewhere: hooks.say(String(localized: "Answered on another device"))
        case .tooLate: hooks.say(String(localized: "Too late, it has ended"))
        case .answeredHere, .ended: break
        }
    }

    // MARK: What went wrong

    /// The original turn and files stay in place while a sent edit needs a choice.
    var blockedEdit: SendOptions?

    var trouble: SessionTrouble? {
        if let blockedEdit {
            return SessionTrouble(id: "edit-choice", kind: .modelUnavailable(modelName(blockedEdit.model)))
        }
        if let unsaved, unsaved.sends == nil || unsaved.sends == sender.sends { return SessionTrouble(id: "not-saved", kind: .notSaved) }
        let busy = sender.atWork || sender.submitting || store.composer.isLeaving || sender.queue.uploadingMessage != nil
            || !outgoing.isEmpty || (isBehind && sender.queue.lastEnd == nil)
            || SendQueueFace.waitingForWorkspace(sender.queue, surroundings) != nil
        // What waited behind the turn is no way on; whatever you sent since is, also while it can't leave.
        let queue = sender.queue
        let movedOn = !queue.entries.isEmpty
            && (queue.pause != .error || queue.entries.contains { $0.state != .waiting || $0.notBefore != nil })
        guard canAct else { return nil }
        let asked = Seen.Asked(lastEnd: sender.queue.lastEnd, busy: busy, movedOn: movedOn, closed: closed,
                               agent: agentName(store.savedAgent), model: options?.model, offers: agentOptions,
                               lostWork: workspaces.document(key)?.lostWork?.stoppedAt)
        let seen = read()
        if seen.trouble?.asked != asked {
            seen.trouble = (asked, SessionTrouble.current(in: snapshot, lastEnd: asked.lastEnd, busy: busy, agent: asked.agent,
                model: modelName, lostWork: workspaces.document(key)?.lostWork, closed: closed, movedOn: movedOn))
        }
        if var found = seen.trouble?.found {
            switch found.kind {
            case .creatorLogin(let agent):
                if workspaces.document(key)?.creatorUserId == key.account.accountID {
                    return SessionTrouble(id: found.id, kind: .signedOut(agent: agent))
                }
                found.creator = creatorName
            case .tooLong, .noRoom:
                // Older workers give no capability. Keep their existing action for locally recognized failures.
                found.canCompact = asks.session?.canCompact ?? (seen.turn?.markedFull != true)
            default: break
            }
            return found
        }
        if !busy, !movedOn, let interruption, let id = interruptedTurn, interruption.id == "turn-" + id {
            return interruption
        }
        return movedOn ? nil : hints.warning
    }

    var planUsage: CloudAgentOptions.Usage? {
        guard canAct, let agent = store.savedAgent ?? options?.agent.rawValue, agent == "claude" || agent == "codex",
              let usage = agentOptions?.agent(agent)?.usage, usage.provider == agent else { return nil }
        return usage
    }

    private var creatorName: String? {
        guard namedCreator?.id == workspaces.document(key)?.creatorUserId else { return nil }
        return namedCreator?.name
    }

    var creatorToName: String? {
        guard let id = workspaces.document(key)?.creatorUserId, id != key.account.accountID else { return nil }
        if case .creatorLogin = trouble?.kind { return id }
        return queue?.wait == .refused(CloudSendOutcome.creatorLoginRequired) ? id : nil
    }

    func nameCreator() async {
        guard let id = creatorToName else { return }
        let name = await workspaces.memberName(id)
        if !Task.isCancelled { namedCreator = (id, name) }
    }

    /// Only a confirmed author may continue a shared turn. The existing sender lookup runs as the page opens.
    var interruptedTurn: String? {
        guard canAct, !sender.atWork, let row = workspaces.document(key), let id = read().turn?.possiblyInterrupted,
              sender.queue.lastEnd?.id != id, !row.isShared || chat?.mine.contains(id) == true else { return nil }
        return id
    }

    func readInterruption() async {
        guard let id = interruptedTurn else { interruption = nil; return }
        await store.queue.waitForLoad()
        guard !Task.isCancelled, id == interruptedTurn else { return }
        var cursor: String?
        repeat {
            await store.loadQueue(next: cursor != nil)
            guard !Task.isCancelled, !store.queue.failed, id == interruptedTurn, let page = store.queue.value else { return }
            guard let next = page.nextAfter else {
                interruption = nil
                guard let receipt = page.everyoneInChat.last, receipt.receipt.userMessageId == id else { return }
                guard receipt.state == .known(.cancelled), !receipt.startFailed else { return }
                let kind: SessionTrouble.Kind
                switch receipt.cancelCause {
                case .workspaceAsleep: kind = .asleep
                case .workspaceSilent: kind = .silent
                default: return
                }
                interruption = SessionTrouble(id: "turn-" + id, kind: kind)
                return
            }
            guard next != cursor else { return }
            cursor = next
        } while true
    }

    /// What was read out of the chat's rows, kept while they are the same: a long turn has many.
    private final class Seen {
        struct Asked: Equatable {
            let lastEnd: ChatSendQueue.TurnEnd?
            let busy: Bool, movedOn: Bool
            let closed: Set<String>
            let agent: String
            let model: String?
            let offers: CloudAgentOptions?
            let lostWork: String?
        }

        let history: TranscriptSnapshot?
        let newest: SessionNewestRows
        let cut: String?
        let snapshot: TranscriptSnapshot?
        lazy var written = SessionPlan.written(in: snapshot)
        var trouble: (asked: Asked, found: SessionTrouble?)?

        init(_ history: TranscriptSnapshot?, newest: SessionNewestRows, cut: String?) {
            self.history = history
            self.newest = newest
            self.cut = cut
            // The page inputs themselves ask the desk about plans. Join just the rows here.
            snapshot = history.map { SessionPageSource(history: $0, newest: newest, cut: cut, inputs: SessionPageInputs()).snapshot }
        }

        /// Only the last turn can still be asking. Stop at its opening instead of decoding the whole chat.
        private lazy var lastTurn: [TranscriptEntry] = {
            guard let snapshot else { return [] }
            var entries: [TranscriptEntry] = []
            for index in snapshot.rows.keys.sorted(by: >) {
                guard let row = snapshot.rows[index] else { continue }
                let entry = TranscriptEntry(id: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt)
                if entry.parent == nil {
                    if entry.isUser { break }
                    entries.append(entry)
                }
                if snapshot.turnOpenings[index] != nil { break }
            }
            return entries.reversed()
        }()

        lazy var parkedPlan = TranscriptPage.parkedPlan(lastTurn)
        lazy var turn = snapshot.flatMap(SessionTroubleTurn.init)
        lazy var asksQuestion = TranscriptPage.asksQuestion(lastTurn)
    }

    @ObservationIgnored private var seen: Seen?

    private func read() -> Seen {
        let history = store.transcript.value?.read.snapshot ?? store.openingRows
        let newest = chat?.newest ?? SessionNewestRows(), cut = chat?.change.cut
        if let seen, seen.history == history, seen.newest == newest, seen.cut == cut { return seen }
        let fresh = Seen(history, newest: newest, cut: cut)
        if let page = store.transcript.value, page.read.snapshot == fresh.snapshot {
            fresh.parkedPlan = page.parkedPlan
            fresh.asksQuestion = page.asksQuestion
        }
        seen = fresh
        return fresh
    }

    /// Since when the agent tries by itself to get its connection back.
    var reconnecting: Date? { SessionTrouble.reconnecting(in: snapshot, busy: sender.atWork) }

    func agentName(_ id: String?) -> String {
        guard let id else { return String(localized: "The agent") }
        return AgentNames.product(agentID: id, name: agentOptions?.agent(id)?.name ?? id)
    }

    private func modelName(_ id: String?) -> String {
        let agent = store.savedAgent.flatMap { agentOptions?.agent($0) }
        guard let id = id ?? options?.model else { return String(localized: "The model") }
        guard let agent, let model = agent.models.first(where: { $0.id == id }) else { return AgentNames.model(id: id) }
        return AgentNames.model(model.label, agentName: agent.name)
    }

    /// The iPhone couldn't keep your message: it stays in the field, and `retry` sends it again.
    /// `inField` is false for what stands nowhere else: that card stays until it is sent.
    func couldNotSave(inField: Bool = true, _ retry: @escaping @MainActor () -> Void) {
        unsaved = Unsaved(retry: retry, sends: inField ? sender.sends : nil)
    }

    private struct Unsaved {
        let retry: @MainActor () -> Void
        /// How many messages had been sent then: once another one goes, the field's words went with it.
        let sends: Int?
    }

    /// A hint can be put away; what stopped the work stays until you go on.
    func canClose(_ trouble: SessionTrouble) -> Bool { trouble.isHint }

    func close(_ trouble: SessionTrouble) {
        hints.close(trouble)
        closed.insert(trouble.id)
    }

    func act(_ action: SessionTrouble.Action, on trouble: SessionTrouble) {
        guard !acting, self.trouble == trouble else { return }
        if trouble.kind == .notSaved {
            let retry = unsaved?.retry
            unsaved = nil
            retry?()
            return
        }
        switch action {
        case .tryAgain: perform { try await self.goOn(from: trouble) }
        case .goOn: perform { try await self.goOn(from: trouble, always: true) }
        case .continueThen(let time):
            guard !sender.queue.pausedAfterStop else { return }
            perform { try await self.goOn(from: trouble, at: time) }
        // The button's menu has set the model before.
        case .chooseModel: perform { try await self.goOn(from: trouble) }
        case .compact, .compactAgain:
            guard trouble.canCompact else { return }
            perform { try await self.compact(trouble) }
        case .signIn(let server):
            perform {
                let owner = OrganizationKey(account: self.key.account, organizationID: self.key.organizationID)
                let repositories = self.workspaces.document(self.key)?.toolRepositories ?? []
                self.hooks.open(try await self.requests.toolSignIn(owner, server: server, repositories: repositories))
            }
        case .newChat: hooks.continueInNewChat()
        case .gotIt:
            perform {
                _ = try await self.requests.dismissLostWork(self.key)
                self.close(trouble)
            }
        }
    }

    private func perform(_ work: @escaping @MainActor () async throws -> Void) {
        acting = true
        Task {
            defer { acting = false }
            do { try await work() } catch SendError.notSaved, SendError.diskFull {
                hooks.say(String(localized: "iPhone is full, not saved"))
            } catch SendError.missingAttachment {
                hooks.say(String(localized: "Couldn’t load files"))
            } catch SendError.inProgress {} catch { hooks.say(String(localized: "That didn’t work. Try again")) }
        }
    }

    @ObservationIgnored weak var chat: SessionChat?

    /// Silence on the socket rules out an immediate refusal. Only the new, completed step confirms success.
    private func compact(_ card: SessionTrouble) async throws {
        let confirmed = asks.session?.canCompact == true
        let previous = read().turn?.manualCompact?.id
        let sent = sender.sends, stopped = sender.stopGeneration, taps = sender.sendTaps
        guard await asks.compact() else { return hooks.say(String(localized: "Couldn’t compact this chat")) }
        // A worker before context-compact-v1 keeps its old behavior, without an automatic send.
        guard confirmed else { return close(card) }
        for attempt in 0..<30 {
            if attempt > 0 { try await Task.sleep(for: .seconds(2)) }
            guard canAct, sender.sends == sent, sender.sendTaps == taps, sender.stopGeneration == stopped, trouble?.id == card.id else { return }
            await store.open(fresh: true)
            guard canAct, sender.sends == sent, sender.sendTaps == taps, sender.stopGeneration == stopped, trouble?.id == card.id else { return }
            guard !store.transcript.failed, let turn = read().turn, let step = turn.manualCompact, step.id != previous else { continue }
            if step.status == "failed" { return }
            if step.status == "completed" {
                try await goOn(from: card, afterCompact: true)
                return
            }
        }
        hooks.say(String(localized: "Couldn’t compact this chat"))
    }

    /// Sends the turn's message once more, or tells the agent to go on with it when it had begun.
    private func goOn(from trouble: SessionTrouble, always: Bool = false, at time: Date? = nil,
                      newChat: SendOptions? = nil, afterCompact: Bool = false) async throws {
        let taps = sender.sendTaps
        // The end this phone read can be of an older turn than the one the card is about.
        if let end = sender.queue.lastEnd, trouble.id != "turn-\(end.id)" { await sender.forgetEnd() }
        let end = sender.queue.lastEnd, stopped = sender.stopGeneration
        let retry = try await trouble.again(in: store, chat: chat, always: always)
        let speed = end?.body == nil ? await store.speedOfMessage(retry.id) : nil
        // Loading the opening can change the card's id from the last row to the opening itself.
        guard let current = self.trouble, current.id == trouble.id || current.id == "turn-\(retry.id)",
              sender.queue.lastEnd == end, sender.stopGeneration == stopped, sender.sendTaps == taps else { return }
        let automaticTurn = afterCompact || time != nil ? retry.id : nil
        try await sender.tryAgain(continuing: retry.continuing, original: retry.words, attachments: retry.attachments, turn: automaticTurn,
                                  historySpeed: speed, options: newChat ?? options ?? SendOptions(continuing: store.metadata), at: time,
                                  newChat: newChat == nil ? nil : hooks.retryInNewChat)
        if newChat != nil { close(current) }
    }

    // MARK: Another agent or model

    /// What the next message may run with: the models of the chat's agent, or of every agent while it has none.
    var offers: SessionOffers {
        offers(agentOptions, keeping: store.savedAgent)
    }

    private func offers(_ options: CloudAgentOptions?, keeping saved: String?) -> SessionOffers {
        let available = options?.offeredAgents ?? []
        let agents = available.contains { $0.id == saved } ? available.filter { $0.id == saved } : available
        return SessionOffers(agents: agents.map { agent in
            SessionOffers.Agent(id: agent.id, name: agentName(agent.id), models: agent.models.map {
                SessionOffers.Model(id: $0.id, name: AgentNames.model($0.label, agentName: agent.name))
            })
        })
    }

    /// Both kinds of card use the current list. A saved refusal describes what was missing at the time.
    private func picker(_ list: CloudAgentOptions?, for agent: String?, effort: String?, mode: String?, excluding missing: String? = nil,
                        switchingAgent: Bool = false, choose: @escaping (AgentChoice, Bool) -> Void) -> SessionModelChoice {
        var offered = offers(list, keeping: switchingAgent ? nil : agent)
        if switchingAgent { offered.agents.removeAll { $0.id == agent } }
        let startsChat = store.savedAgent != nil && !offered.agents.contains { $0.id == self.store.savedAgent }
        let choices = startsChat ? offered : offered.without(missing)
        return SessionModelChoice(offers: choices, startsChat: startsChat) { model, agent in
            guard choices.agents.contains(where: { $0.id == agent && $0.models.contains(where: { $0.id == model }) }),
                  let choice = list?.choice(preferring: AgentChoice(agent: agent, model: model, effort: effort,
                                                                   permissionMode: mode ?? "")) else { return }
            choose(choice, startsChat)
        } read: { self.readOffers() }
    }

    func models(for trouble: SessionTrouble) -> SessionModelChoice {
        let list = blockedEdit == nil ? agentOptions : sender.choices ?? agentOptions
        let original = blockedEdit ?? options
        return picker(list, for: store.savedAgent, effort: original?.effort, mode: original?.permissionMode?.rawValue,
                      excluding: trouble.missingModel) { choice, startsChat in
            guard !self.acting, self.trouble == trouble else { return }
            if self.blockedEdit != nil {
                self.hooks.sendEdit(choice)
            } else if startsChat, let options = SendOptions(choice), self.hooks.retryInNewChat != nil {
                self.perform { try await self.goOn(from: trouble, newChat: options) }
            } else if !startsChat {
                self.store.picked = choice
                self.act(.chooseModel, on: trouble)
            }
        }
    }

    /// Runs the next messages with this model, in the mode and with the effort of now where it has them.
    func pick(_ model: String, of agent: String) {
        guard let options = agentOptions else { return }
        let now = choice(of: options)
        store.picked = options.choice(preferring: AgentChoice(agent: agent, model: model, effort: now?.effort,
                                                              permissionMode: now?.permissionMode ?? ""))
    }

    /// Reads what the workspace offers once more.
    func readOffers() {
        Task {
            await workspaces.loadAgentOptions(key, again: true)
            if let options = agentOptions { sender.choices = options }
        }
    }

    // MARK: Messages that wait

    var queue: SendQueueFace? {
        SendQueueFace(sender.queue, surroundings) { id in
            replacement(for: id)?.offers.agents.isEmpty == false
        }
    }

    var messages: [SessionQueuedMessage] { SessionQueuedMessage.waiting(in: sender.queue, surroundings) }

    /// The words for a refusal.
    var why: String? {
        guard case .refused(let reason)? = queue?.wait else { return nil }
        let row = workspaces.document(key), entry = sender.queue.entries.first { $0.id == queue?.first }
        let request = entry.flatMap { try? JSONDecoder().decode(CloudPromptRequest.self, from: $0.body) }
        if reason == "prompt_speed_unavailable", request?.speed == .fast {
            return String(localized: "Fast isn’t available right now")
        }
        if reason == ChatSendQueue.missingModel, let model = request?.model {
            return String(localized: "\(AgentNames.model(id: model)) isn’t available")
        }
        if reason == ChatSendQueue.startFailed || reason == "workspace_unavailable", let words = SessionStartFailure.words(row) { return words }
        let agent = request?.agentId.rawValue
        return SessionTrouble.refusal(reason, agent: agent.map(agentName), creator: creatorName,
                                      mine: row?.creatorUserId == key.account.accountID)
    }

    func replacement(for id: String) -> SessionModelChoice? {
        guard let entry = sender.queue.entries.first(where: { $0.id == id }) else { return nil }
        let login = entry.reason == CloudSendOutcome.creatorLoginRequired || entry.reason == "agent_login_required"
        guard login || entry.reason == ChatSendQueue.missingAgent || entry.reason == ChatSendQueue.missingModel,
              let request = try? JSONDecoder().decode(CloudPromptRequest.self, from: entry.plainBody) else { return nil }
        return picker(sender.choices ?? agentOptions, for: request.agentId.rawValue, effort: request.effort,
                      mode: request.permissionMode?.rawValue, switchingAgent: login) { pick, startsChat in
            guard self.starting == nil, self.sender.queue.entries.contains(entry), let options = SendOptions(pick) else { return }
            if login { self.sender.loginWatch?.cancel() }
            self.starting = id
            Task {
                defer { self.starting = nil }
                guard self.sender.queue.entries.contains(entry) else { return }
                if startsChat {
                    let content = SendContent(text: entry.text, prompt: request.prompt, bubble: request.bubble, names: entry.attachments)
                    await self.hooks.moveToNewChat?(id, content, options)
                } else {
                    self.store.picked = pick
                    await self.sender.retry(id, with: options)
                }
            }
        }
    }

    /// The card's button is at work.
    var queueBusy: Bool { starting != nil || sender.checking }

    func act(_ action: SendQueueFace.Action) {
        switch action {
        case .resume: Task { await sender.resume() }
        case .check: Task { await sender.check() }
        case .retry(let id): retry(id)
        // The button's menu has set the agent and its model before.
        case .chooseAgent(let id):
            if let options { Task { await sender.retry(id, with: options) } }
        }
    }

    /// One whose workspace didn't start needs that first.
    private func retry(_ id: String) {
        guard starting == nil else { return }
        let reason = sender.queue.entries.first { $0.id == id }?.reason
        guard reason == ChatSendQueue.startFailed || reason == "workspace_unavailable" else {
            Task { await sender.retry(id) }
            return
        }
        starting = id
        Task {
            defer { starting = nil }
            do {
                let failed = workspaces.document(key)?.state == .known(.failed)
                let guarded = try await sender.wakeForRetry(id, recover: failed)
                if !guarded {
                    _ = failed ? try await requests.recoverWorkspace(key) : try await requests.startWorkspace(key)
                }
            } catch let refusal as CloudRefusal where refusal.code == "workspace_stopped" {
                return
            } catch let refusal as CloudRefusal where refusal.code == "workspace_not_recoverable" {
                return hooks.say(String(localized: "This workspace can’t be started again"))
            } catch {
                // The message says for itself whether it can go: a workspace that runs by now takes it.
            }
            await sender.retry(id)
        }
    }

    func act(_ row: SessionQueueRowAction) {
        switch row {
        case .sendNow(let id): Task { await sender.sendNow(id) }
        case .edit(let id): if let request = sender.edit(id) { hooks.edit(request) }
        case .top(let id): Task { await sender.moveToTop(id) }
        case .copy(let id):
            if let message = messages.first(where: { $0.id == id }) { SessionClipboard.copy(message.text) }
        case .delete(let id): Task { await sender.remove(id) }
        case let .move(id, to: place): Task.immediate { await sender.move(id, to: place) }
        }
    }

    // MARK: Stopping

    /// Beside Send while something can be stopped. Not beside a plan that waits: nothing works then, and Reject ends it.
    var showsStop: Bool {
        if case .plan = front { return false }
        return sender.canStop && canAct
    }

    func stop() { Task { await sender.stopTurn() } }

    func checkStop() { Task { await sender.checkStop() } }
}
