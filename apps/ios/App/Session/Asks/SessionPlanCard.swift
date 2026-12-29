import SwiftUI
import ZerosCore

enum SessionPlanAnswer {
    case approve, reject
}

/// The plan the agent wants a yes for: its steps in short, and a tap opens the whole of it. Nothing changes in the
/// workspace until you answer. Words in the message field ask for another plan.
struct SessionPlanCard: View {
    let plan: SessionPlan
    let state: LiveAskSession.AnswerState?
    /// "1 of 2", when several wait.
    let place: Text?
    /// Hands the plan to a new chat; nil where none can be started.
    let newChat: (() -> Void)?
    var maxHeight: CGFloat = 380
    let answer: ((SessionPlanAnswer) -> Void)?
    @State private var opened = false
    /// What "Try again" sends once more.
    @State private var last: SessionPlanAnswer?

    var body: some View {
        SessionCard {
            SessionCardFit(maxHeight: maxHeight) {
                Button { opened = true } label: { SessionPlanWords(plan: plan, place: place) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens the whole plan")
                    .accessibilityIdentifier("plan-open")
                if let problem = SessionAnswerProblem.text(state) { SessionCardNote(text: problem, bad: true) }
            } buttons: {
                if let send {
                    SessionPlanButtons(plan: plan, again: state == .unconfirmed ? last : nil, newChat: newChat, answer: send)
                }
            }
        }
        .sessionAnswering(state)
        .accessibilityIdentifier("ask-plan")
        .sheet(isPresented: $opened) { SessionPlanSheet(plan: plan, newChat: newChat, answer: send) }
    }

    private var send: ((SessionPlanAnswer) -> Void)? {
        guard let answer else { return nil }
        return { choice in
            last = choice
            answer(choice)
        }
    }
}

/// The card's title and its numbered steps. A plan without a list says what it is about instead.
private struct SessionPlanWords: View {
    let plan: SessionPlan
    let place: Text?
    @ScaledMetric(relativeTo: .callout) private var column: CGFloat = 16

    var body: some View {
        VStack(alignment: .leading, spacing: SessionCardMetrics.gap) {
            SessionCardTitle(title: Text("Plan ready for review")) {
                place
                Image("lucide-maximize-2").font(.callout).accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 9) {
                if plan.steps.isEmpty { Text(verbatim: plan.title) }
                ForEach(Array(plan.steps.prefix(SessionPlan.shown).enumerated()), id: \.offset) { index, step in
                    row(Text(verbatim: String(index + 1)), Text(verbatim: step))
                }
                if plan.steps.count > SessionPlan.shown {
                    row(Text(verbatim: ""), Text(String(localized: "\(plan.steps.count - SessionPlan.shown) more"))
                        .foregroundStyle(ZerosColor.secondary))
                }
            }
            .boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private func row(_ number: Text, _ words: Text) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            number.foregroundStyle(ZerosColor.secondary).monospacedDigit().frame(minWidth: column, alignment: .trailing)
            words.fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// Reject, Approve and the round button, on the card and under the opened plan.
struct SessionPlanButtons: View {
    let plan: SessionPlan
    /// The answer that didn't arrive.
    var again: SessionPlanAnswer?
    let newChat: (() -> Void)?
    let answer: (SessionPlanAnswer) -> Void

    var body: some View {
        SessionCardActions {
            SessionCardButton(title: Text("Reject"), id: "plan-reject") { answer(.reject) }
            if let again {
                SessionCardButton(title: Text("Try again"), bright: true, id: "ask-again") { answer(again) }
            } else {
                SessionCardButton(title: Text("Approve"), bright: true, id: "plan-approve") { answer(.approve) }
                SessionCardMenu(id: "plan-more") {
                    if let newChat {
                        Button(action: newChat) { Label("Implement in new chat", image: "lucide-square-pen") }
                    }
                    Button(action: copy) { Label("Copy plan", image: "lucide-copy") }
                }
            }
        }
    }

    private func copy() {
        SessionClipboard.copy(plan.markdown)
    }
}

/// The plan's card while you write: your words go to the agent as a note with the yes, or alone as a wish for another plan.
struct SessionPlanSmall: View {
    let plan: SessionPlan
    let hasWords: Bool
    let approve: () -> Void

    var body: some View {
        SessionSmallCard {
            Text("Plan ready").boardFont(16, weight: .semibold, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
                .fixedSize(horizontal: false, vertical: true)
            Text(verbatim: plan.steps.isEmpty ? plan.title : sessionCounted("^[\(plan.steps.count) step](inflect: true)"))
                .boardFont(14).foregroundStyle(ZerosColor.secondary)
                .fixedSize(horizontal: false, vertical: true)
        } button: {
            SessionCardButton(title: hasWords ? Text("Approve with note") : Text("Approve"), bright: true, fits: true,
                              small: true, id: "plan-approve", action: approve)
        }
        .accessibilityIdentifier("ask-plan-small")
    }
}
