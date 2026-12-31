import SwiftUI

/// How much room a card above the message field gets.
enum SessionCardForm: Equatable {
    case full
    /// While you write: what it asks and one line more.
    case small
    /// Under another card: one line.
    case line
}

private struct SessionCardFormKey: EnvironmentKey {
    static let defaultValue = SessionCardForm.full
}

extension EnvironmentValues {
    var sessionCardForm: SessionCardForm {
        get { self[SessionCardFormKey.self] }
        set { self[SessionCardFormKey.self] = newValue }
    }
}

/// One card of the place above the message field. The dock asks each whether it has something to show, so that it can
/// keep the order and the limit.
protocol SessionDockCard: View {
    init(model: SessionModel)
    static func isShown(_ model: SessionModel) -> Bool
}

/// Which cards stand above the message field, from top to bottom, and in which form: what needs you on top, what waits
/// to be sent next to the field, never more than two.
struct SessionDockPlan: Equatable {
    enum Slot: CaseIterable {
        case ask, error, background, queue
        /// Quiet lines, which wait until nothing asks and you don't write.
        case setup, pullRequest
        /// Next to the field, whatever else stands there.
        case wake
    }

    struct Item: Equatable, Identifiable {
        let slot: Slot
        let form: SessionCardForm
        var id: Slot { slot }
    }

    let items: [Item]

    init(shown: Set<Slot>, writing: Bool, waiting: Bool = false, errorIsHint: Bool = false) {
        if waiting, shown.contains(.queue) {
            let first: Slot = shown.contains(.ask) ? .ask : shown.contains(.error) && !errorIsHint ? .error : .queue
            items = [Item(slot: first, form: writing ? .small : .full)]
            return
        }

        // Who goes first when there are more than two, and then who stands on top.
        let important = [Slot.ask, .error, .queue, .background].filter(shown.contains).prefix(2)
        let cards = [Slot.ask, .error, .background, .queue].filter(important.contains)
        var items = cards.enumerated().map { place, slot in
            Item(slot: slot, form: place > 0 ? .line : writing ? .small : .full)
        }
        if !writing, cards.count < 2, !cards.contains(.ask), let line = [Slot.setup, .pullRequest].first(where: shown.contains) {
            items.append(Item(slot: line, form: .full))
        }
        if shown.contains(.wake) { items.append(Item(slot: .wake, form: .full)) }
        self.items = items
    }
}

extension SessionDockPlan {
    @MainActor init(shown: Set<Slot>, writing: Bool, desk: SessionDesk) {
        let hint = shown.contains(.error) && !desk.asksAboutStop && desk.trouble?.isHint == true
        let waiting = shown.contains(.queue) && ((shown.contains(.error) && !hint) || SessionQueueCard.blocks(desk))
        self.init(shown: shown, writing: writing, waiting: waiting, errorIsHint: hint)
    }
}

struct SessionDock: View {
    let model: SessionModel

    private var plan: SessionDockPlan {
        let shown = Set(SessionDockPlan.Slot.allCases.filter { card($0).isShown(model) })
        return SessionDockPlan(shown: shown, writing: model.isWriting, desk: model.desk)
    }

    private func card(_ slot: SessionDockPlan.Slot) -> any SessionDockCard.Type {
        switch slot {
        case .ask: SessionAskCards.self
        case .error: SessionErrorCard.self
        case .background: SessionBackgroundCard.self
        case .queue: SessionQueueCard.self
        case .setup: SessionSetupLine.self
        case .pullRequest: SessionPullRequestPill.self
        case .wake: SessionWakeLine.self
        }
    }

    var body: some View {
        let plan = plan
        VStack(spacing: SessionMetrics.dockGap) {
            ForEach(plan.items) { item in
                view(item.slot)
                    .environment(\.sessionCardForm, item.form)
                    .transition(.sessionCard)
            }
        }
        .animation(.snappy(duration: 0.25), value: plan)
        .modifier(SessionCardsSpoken(desk: model.desk))
        .task(id: model.row?.wakesOnUseUntil) { await model.waitForUseToEnd() }
    }

    @ViewBuilder private func view(_ slot: SessionDockPlan.Slot) -> some View {
        switch slot {
        case .ask: SessionAskCards(model: model)
        case .error: SessionErrorCard(model: model)
        case .background: SessionBackgroundCard(model: model)
        case .queue: SessionQueueCard(model: model)
        case .setup: SessionSetupLine(model: model)
        case .pullRequest: SessionPullRequestPill(model: model)
        case .wake: SessionWakeLine(model: model)
        }
    }
}
