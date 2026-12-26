import SwiftUI
import ZerosCore

/// The card of what the agent asks now, in its small form while you write.
struct SessionAskCards: View {
    let desk: SessionDesk
    var maxHeight: CGFloat = 380

    var body: some View {
        let place = desk.place.map { Text(verbatim: $0) }
        switch desk.front {
        case .question(let question): SessionAskQuestion(desk: desk, question: question, place: place, maxHeight: maxHeight)
        case let .page(question, option, url):
            SessionOpenPageCard(server: question.form?.server, page: url, state: desk.state, place: place, maxHeight: maxHeight) {
                desk.open(option, at: url, of: question)
            } leave: {
                desk.leave(question, question.allowsDecline ? .decline : .skip)
            }
        case .approval(let approval): SessionAskApproval(desk: desk, approval: approval, place: place, maxHeight: maxHeight)
        case .plan(let plan): SessionAskPlan(desk: desk, plan: plan, place: place, maxHeight: maxHeight)
        case nil: EmptyView()
        }
    }
}

private struct SessionAskQuestion: View {
    let desk: SessionDesk
    let question: LiveQuestion
    let place: Text?
    let maxHeight: CGFloat

    var body: some View {
        // What you write in the message field is the answer, so only the question stays above it. A form and a secret have
        // fields of their own, and stay whole.
        if desk.isWriting, desk.takesWords, desk.state == nil {
            SessionQuestionSmall(question: question, draft: desk.draft(for: question), words: desk.words)
        } else {
            SessionQuestionCard(question: question, state: desk.state, place: place, draft: draft, maxHeight: maxHeight) {
                desk.send($0, to: question)
            } leave: {
                desk.leave(question, $0)
            } again: {
                desk.again()
            }
        }
    }

    private var draft: Binding<LiveAskDraft> {
        Binding { desk.draft(for: question) } set: { desk.keep($0, for: question) }
    }
}

private struct SessionAskApproval: View {
    let desk: SessionDesk
    let approval: LiveApproval
    let place: Text?
    let maxHeight: CGFloat

    var body: some View {
        if desk.isWriting, desk.state == nil {
            SessionApprovalSmall(approval: approval, workspace: desk.folder) { desk.hooks.fold() }
        } else {
            SessionApprovalCard(approval: approval, state: desk.state, place: place, workspace: desk.folder,
                                row: desk.row(of: approval), maxHeight: maxHeight) {
                desk.choose($0, for: approval)
            } again: {
                desk.again()
            }
        }
    }
}

private struct SessionAskPlan: View {
    let desk: SessionDesk
    let plan: SessionDesk.Plan
    let place: Text?
    let maxHeight: CGFloat

    var body: some View {
        if desk.isWriting, desk.state == nil {
            SessionPlanSmall(plan: plan.plan, hasWords: !desk.words.isEmpty) {
                let note = desk.words
                desk.hooks.clear()
                desk.answer(plan, .approve, note: note)
            }
        } else {
            SessionPlanCard(plan: plan.plan, state: desk.state, place: place, newChat: newChat, maxHeight: maxHeight) {
                desk.answer(plan, $0)
            }
        }
    }

    private var newChat: (() -> Void)? { desk.newChat.map { start in { start(plan) } } }
}

/// What went wrong, and a Stop without an answer.
struct SessionErrorCard: View {
    let desk: SessionDesk

    var body: some View {
        if let trouble = desk.trouble {
            SessionTroubleCard(trouble: trouble, working: desk.acting, act: { desk.act($0, on: trouble) }, close: close(trouble))
                .id(trouble.id)
        }
    }

    private func close(_ trouble: SessionTrouble) -> (() -> Void)? {
        desk.canClose(trouble) ? { withAnimation(.snappy) { desk.close(trouble) } } : nil
    }
}

/// Every card above the message field, from the top down.
struct SessionDeskCards: View {
    let desk: SessionDesk
    var maxHeight: CGFloat = 380

    var body: some View {
        let cards = desk.cards
        VStack(spacing: 8) {
            ForEach(cards, id: \.self) { card in
                switch card {
                case .ask: SessionAskCards(desk: desk, maxHeight: maxHeight)
                case .stop: SessionStopCard(checking: desk.sender.checkingStop) { desk.checkStop() }
                case .trouble: SessionErrorCard(desk: desk)
                case .queue: SessionQueueCard(desk: desk, oneLine: cards.first == .ask)
                }
            }
            .transition(.opacity.combined(with: .move(edge: .bottom)))
        }
        .animation(.snappy, value: cards)
        .sessionDesk(desk)
    }
}

private struct SessionDeskWork: ViewModifier {
    let desk: SessionDesk
    @Environment(\.scenePhase) private var scene

    func body(content: Content) -> some View {
        // In the background no socket stays open; coming back opens it again, and the workspace repeats what it waits on.
        let agent = scene == .background ? nil : desk.listening
        content
            .task(id: agent) { if let agent { await desk.asks.run(desk.store.key, agentId: agent) } }
            .onChange(of: desk.sender.stopNote) { _, note in
                if let note { desk.hooks.say(SessionStopNotice(note).text) }
            }
    }
}

extension View {
    /// Listens for what the agent asks, and says how a Stop ended.
    func sessionDesk(_ desk: SessionDesk) -> some View { modifier(SessionDeskWork(desk: desk)) }
}
