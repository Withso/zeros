import SwiftUI
import ZerosCore

/// What the agent asks: a question, an approval or a plan. While you write it is small, where your words are its answer or
/// go out beside it.
struct SessionAskCards: SessionDockCard {
    let desk: SessionDesk
    /// Any field's keyboard, a card's own field included.
    @State private var hasKeyboard = false
    /// The ask whose buttons can be pressed.
    @State private var ready: String?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.sessionCardRoom) private var room
    @Environment(\.verticalSizeClass) private var heightClass

    init(model: SessionModel) { self.init(desk: model.desk) }

    init(desk: SessionDesk) { self.desk = desk }

    static func isShown(_ model: SessionModel) -> Bool { model.desk.shown.contains(.ask) }

    /// The next ask takes the last one's place at once. The second tap of a double tap would answer it unread.
    private var isReady: Bool { ready == nil || ready == front }

    private var front: String? {
        switch desk.front {
        case .question(let question), .page(let question, _, _): question.id
        case .approval(let approval): approval.id
        case .plan(let plan):
            switch plan.source {
            case .live(let approval): approval.id
            case .parked(let id), .written(let id): id
            }
        case nil: nil
        }
    }

    var body: some View {
        card
            .allowsHitTesting(isReady)
            .task(id: front) {
                if !isReady { try? await Task.sleep(for: .milliseconds(600)) }
                if !Task.isCancelled { ready = front }
            }
            .transition(.sessionCard)
            .background(alignment: .top) { if desk.place != nil { SessionCardBehind() } }
            .padding(.top, desk.place == nil ? 0 : SessionCardBehind.height)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                hasKeyboard = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                hasKeyboard = false
            }
    }

    /// As drawn, or at the largest text sizes what the screen has, less the message field and a few lines of the chat. On a
    /// phone on its side it ends under the title, and its words scroll.
    private var maxHeight: CGFloat {
        if heightClass == .compact, room > 0 { min(380, max(100, room - (typeSize.isAccessibilitySize ? 110 : 80))) }
        else if hasKeyboard { 260 } else if typeSize.isAccessibilitySize, room > 0 { max(200, room - 150) } else { 380 }
    }

    @ViewBuilder private var card: some View {
        let place = desk.place.map { Text(verbatim: $0) }
        switch desk.front {
        case .question(let question): SessionAskQuestion(desk: desk, question: question, place: place, maxHeight: maxHeight)
        case let .page(question, option, url):
            SessionOpenPageCard(ask: question.id, server: question.form?.server, page: url, state: desk.state, place: place,
                                maxHeight: maxHeight) {
                desk.open(option, at: url, of: question)
            } leave: {
                desk.leave(question, question.allowsDecline ? .decline : .skip)
            }
        case .approval(let approval): SessionAskApproval(desk: desk, approval: approval, place: place, maxHeight: maxHeight)
        case .plan(let plan): SessionAskPlan(desk: desk, plan: plan, place: place, maxHeight: maxHeight)
        case nil:
            switch desk.readOnlyAsk {
            case .question(let items): SessionReadOnlyQuestion(items: items, place: place, maxHeight: maxHeight)
            case .approval(let row):
                SessionApprovalCard(reading: row, chat: desk.store.key.chatID, workspace: desk.folder, place: place, maxHeight: maxHeight)
            case .liveApproval(let approval):
                SessionApprovalCard(approval: approval, state: nil, place: place, workspace: desk.folder,
                                    row: desk.row(of: approval), maxHeight: maxHeight, choose: nil, again: nil)
            case .plan(let plan):
                SessionPlanCard(plan: plan, state: nil, place: place, newChat: nil, maxHeight: maxHeight, answer: nil)
            case nil: EmptyView()
            }
        }
    }
}

private struct SessionCardRoomKey: EnvironmentKey { static let defaultValue: CGFloat = 0 }
private struct SessionSmallCardRoomKey: EnvironmentKey { static let defaultValue: CGFloat = 0 }

extension EnvironmentValues {
    /// The chat's height between its bar and the screen's end, at the largest text sizes and on a phone on its side only.
    var sessionCardRoom: CGFloat {
        get { self[SessionCardRoomKey.self] }
        set { self[SessionCardRoomKey.self] = newValue }
    }

    /// What of it a small card has between the bar and the message field.
    var sessionSmallCardRoom: CGFloat {
        get { self[SessionSmallCardRoomKey.self] }
        set { self[SessionSmallCardRoomKey.self] = newValue }
    }
}

/// The edge of the next card behind the first one, when several wait.
private struct SessionCardBehind: View {
    static let height: CGFloat = 10

    var body: some View {
        UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22)
            .fill(ZerosColor.surface.opacity(0.7))
            .strokeBorder(ZerosColor.ink.opacity(0.12), lineWidth: 1)
            // Its lower end lies under the first card's round corners.
            .frame(height: Self.height + SessionCardMetrics.radius)
            .padding(.horizontal, SessionCardMetrics.padding)
            .offset(y: -Self.height)
    }
}

private struct SessionAskQuestion: View {
    let desk: SessionDesk
    let question: LiveQuestion
    let place: Text?
    let maxHeight: CGFloat
    @Environment(\.sessionCardForm) private var form

    var body: some View {
        // What you write in the message field is the answer, so only the question stays above it. A form and a secret have
        // fields of their own, and stay whole.
        if form == .small, desk.takesWords, desk.mayFold {
            SessionQuestionSmall(question: question, draft: desk.draft(for: question), words: desk.words) { desk.hooks.fold() }
                .sessionAnswering(desk.state)
                .transition(.sessionCard)
        } else {
            SessionQuestionCard(question: question, state: desk.state, place: place, draft: draft, maxHeight: maxHeight) {
                desk.send($0, to: question)
            } leave: {
                desk.leave(question, $0)
            } again: {
                desk.again()
            }
            .transition(.sessionCard)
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
    @Environment(\.sessionCardForm) private var form

    var body: some View {
        if form == .small, desk.mayFold {
            SessionApprovalSmall(approval: approval, workspace: desk.folder) { desk.hooks.fold() }
                .sessionAnswering(desk.state)
                .transition(.sessionCard)
        } else {
            SessionApprovalCard(approval: approval, state: desk.state, place: place, workspace: desk.folder,
                                row: desk.row(of: approval), maxHeight: maxHeight) {
                desk.choose($0, for: approval)
            } again: {
                desk.again()
            }
            .transition(.sessionCard)
        }
    }
}

private struct SessionAskPlan: View {
    let desk: SessionDesk
    let plan: SessionDesk.Plan
    let place: Text?
    let maxHeight: CGFloat
    @Environment(\.sessionCardForm) private var form

    var body: some View {
        if form == .small, desk.mayFold {
            SessionPlanSmall(plan: plan.plan, hasWords: !desk.planNote.isEmpty) {
                desk.approveFromField(plan)
            }
            .sessionAnswering(desk.state)
            .transition(.sessionCard)
        } else {
            SessionPlanCard(plan: plan.plan, state: desk.state, place: place, newChat: newChat, maxHeight: maxHeight) {
                desk.answer(plan, $0)
            }
            .transition(.sessionCard)
        }
    }

    private var newChat: (() -> Void)? { desk.newChat.map { start in { start(plan) } } }
}
