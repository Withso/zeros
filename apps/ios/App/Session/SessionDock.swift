import SwiftUI

/// How much room a card above the message field gets.
enum SessionCardForm: Equatable {
    case full
    /// While you write: what it asks and one line more.
    case small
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

protocol SessionDockCard: View {
    init(model: SessionModel)
    static func isShown(_ model: SessionModel) -> Bool
}

struct SessionDockPlan: Equatable {
    enum Slot: CaseIterable { case ask, error, background, queue, setup, limit, wake, pullRequest }

    struct Item: Equatable, Identifiable {
        let slot: Slot
        let form: SessionCardForm
        var id: Slot { slot }
    }

    let items: [Item]
    let card: Slot?

    init(shown: Set<Slot>, writing: Bool, waiting: Bool = false, errorIsHint: Bool = false,
         failure: Slot? = nil, opened: Slot? = nil, focused: Bool? = nil) {
        if shown.contains(.ask) {
            card = .ask
        } else if shown.contains(.error), !errorIsHint {
            card = .error
        } else if let failure, shown.contains(failure) {
            card = failure
        } else if waiting, shown.contains(.queue) {
            card = .queue
        } else if shown.contains(.error) {
            card = .error
        } else if let opened, shown.contains(opened), opened == .queue || !writing {
            card = opened
        } else {
            card = nil
        }
        if let card {
            // A draft may outlast the keyboard. Refocusing must fold a blocked list even then.
            let small = card == .ask && writing || card == .queue && waiting && (focused ?? writing)
            items = [Item(slot: card, form: small ? .small : .full)]
        } else {
            let order: [Slot] = writing ? [.queue] : [.background, .queue, .setup, .limit, .wake, .pullRequest]
            items = order.filter(shown.contains).prefix(2).map { Item(slot: $0, form: .full) }
        }
    }
}

extension SessionDockPlan {
    @MainActor init(shown: Set<Slot>, writing: Bool, desk: SessionDesk, failure: Slot? = nil, opened: Slot? = nil, focused: Bool? = nil) {
        let hint = shown.contains(.error) && !desk.asksAboutStop && desk.trouble?.isHint == true
        self.init(shown: shown, writing: writing, waiting: shown.contains(.queue) && SessionQueueCard.blocks(desk),
                  errorIsHint: hint, failure: failure, opened: opened, focused: focused)
    }
}

struct SessionDock: View {
    let model: SessionModel
    @State private var managing: String?
    @State private var opened: SessionDockPlan.Slot?
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.verticalSizeClass) private var heightClass
    @Environment(\.sessionCardRoom) private var room

    /// From a card to the message field.
    static let cardGap: CGFloat = 12

    /// On a phone on its side the keyboard leaves room for the message field only. The cards come back when it goes.
    private var hasRoom: Bool { heightClass != .compact || !model.fieldFocused || room == 0 || room > 160 }

    private var plan: SessionDockPlan {
        var shown = model.desk.shown
        if SessionBackgroundCard.isShown(model) { shown.insert(.background) }
        if SessionSetupLine.isShown(model) { shown.insert(.setup) }
        if SessionWakeLine.isShown(model) { shown.insert(.wake) }
        if !model.isWriting, SessionPullRequestPill.isShown(model) { shown.insert(.pullRequest) }
        let failure: SessionDockPlan.Slot? = model.setupStage == .failed ? .setup :
            model.wakeStage == .failed || model.wakeStage == .closed ? .wake : nil
        return SessionDockPlan(shown: shown, writing: model.isWriting, desk: model.desk,
                               failure: failure, opened: opened, focused: model.fieldFocused)
    }

    private func failureID(_ plan: SessionDockPlan) -> String? {
        let desk = model.desk
        guard desk.sender.editing == nil, desk.queue != nil else { return nil }
        switch plan.card {
        case .setup: return "setup"
        case .wake: return "wake"
        case .error: return desk.asksAboutStop ? "stop" : nil
        default: return nil
        }
    }

    var body: some View {
        let plan = plan
        let failure = failureID(plan)
        let arrow = !model.atEnd && SessionTimelineState.current(model) == .chat
        let pills = plan.card == nil && !plan.items.isEmpty
        let hasRoom = hasRoom
        VStack(spacing: 0) {
            if !hasRoom {
                EmptyView()
            } else if let failure, managing == failure {
                SessionQueueCard(desk: model.desk, onFold: { managing = nil })
                    .transition(.sessionCard)
            } else if let card = plan.card, let item = plan.items.first {
                cardView(card)
                    .environment(\.sessionCardForm, item.form)
                    .environment(\.sessionQueueLink, link(failure))
                    .geometryGroup()
                    .transition(.sessionCard)
            } else if pills {
                SessionPillChoices(slots: plan.items.map(\.slot), arrow: arrow, canWake: model.wakeStage == .asleep,
                                   numbered: model.work.pull?.number != nil) { slot, fit in
                    pill(slot, fit)
                }
                .transition(.sessionCard)
            }
        }
        .frame(maxWidth: .infinity)
        .overlay(alignment: pills ? .trailing : .topTrailing) {
            if arrow, hasRoom {
                SessionJumpButton(isNews: model.unseen) { model.jumpToEnd += 1 }
                    .offset(y: pills ? 0 : -54)
                    .transition(.opacity)
            }
        }
        .padding(.bottom, plan.items.isEmpty || !hasRoom ? 0 : pills ? 10 : Self.cardGap)
        .animation(reduced ? nil : .snappy(duration: 0.25), value: plan)
        .animation(reduced ? nil : .snappy(duration: 0.25), value: managing)
        .animation(reduced ? nil : .snappy(duration: 0.25), value: hasRoom)
        .onChange(of: failure) { managing = nil }
        .onChange(of: plan.card) { _, card in
            if card != opened { opened = nil }
        }
        .onChange(of: model.isWriting) { if model.isWriting { opened = nil } }
        .onChange(of: model.fieldFocused) { _, focused in
            if focused {
                opened = nil
                managing = nil
            }
        }
        .modifier(SessionCardsSpoken(desk: model.desk))
        .task(id: model.row?.wakesOnUseUntil) { await model.waitForUseToEnd() }
        .task(id: model.setupStage) {
            if case .running = model.setupStage { await model.work.setup.followRetry() }
        }
    }

    private func link(_ failure: String?) -> SessionQueueLink? {
        guard let failure, let count = model.desk.queue?.count else { return nil }
        return SessionQueueLink(count: count) {
            model.showCards()
            managing = failure
        }
    }

    @ViewBuilder private func cardView(_ slot: SessionDockPlan.Slot) -> some View {
        switch slot {
        case .ask: SessionAskCards(model: model)
        case .error: SessionErrorCard(model: model)
        case .background: SessionBackgroundCard(model: model) { opened = nil }
        case .queue:
            if opened == .queue {
                SessionQueueCard(desk: model.desk, onFold: { opened = nil })
            } else {
                SessionQueueCard(model: model)
            }
        case .setup: SessionSetupLine(model: model)
        case .wake: SessionWakeLine(model: model)
        case .limit, .pullRequest: EmptyView()
        }
    }

    @ViewBuilder private func pill(_ slot: SessionDockPlan.Slot, _ fit: SessionPillFit) -> some View {
        switch slot {
        case .background:
            SessionBackgroundPill(rows: model.backgroundRows, moving: model.animatesDock, compact: fit == .compact) { opened = .background }
        case .queue:
            if let face = model.desk.queue {
                Button {
                    model.showCards()
                    opened = .queue
                } label: {
                    HStack(spacing: 6) {
                        Image("lucide-clock").font(.system(size: 15)).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
                        if fit == .compact { Text(verbatim: face.count.formatted()) }
                        else { Text("\(face.count) queued") }
                    }
                }
                .buttonStyle(SessionPillStyle())
                .accessibilityLabel(Text(verbatim: sessionCounted("^[\(face.count) queued message](inflect: true)")))
                .accessibilityValue("Collapsed")
                .contextMenu {
                    if face.count == 1, let message = model.desk.messages.first {
                        SessionQueueMenu(message: message) { model.desk.act($0) }
                    }
                }
                .accessibilityIdentifier("queue-card")
            }
        case .setup: SessionSetupLine(model: model, compact: fit == .compact)
        case .limit:
            if let warning = model.desk.hints.warning {
                Button { model.desk.close(warning) } label: {
                    HStack(spacing: 8) {
                        if fit == .brief, case .planUsage(let percent, let weekly) = warning.kind {
                            if weekly { Text("\(percent)% weekly") } else { Text("\(percent)% of 5h") }
                        } else if fit == .compact, case .planUsage(let percent, _) = warning.kind {
                            Text(verbatim: percent.formatted(.percent.scale(1)))
                        } else {
                            Text(verbatim: warning.title)
                        }
                        Image("lucide-x").font(.footnote).foregroundStyle(ZerosColor.secondary).accessibilityHidden(true)
                    }
                }
                .buttonStyle(SessionPillStyle())
                .accessibilityLabel(Text(verbatim: warning.title))
                .accessibilityHint("Dismisses this warning")
                .accessibilityIdentifier("trouble-close")
            }
        case .pullRequest: SessionPullRequestPill(model: model, fit: fit)
        case .wake: SessionWakeLine(model: model, short: fit.shortWake)
        case .ask, .error: EmptyView()
        }
    }
}

struct SessionQueueLink: Sendable {
    let count: Int
    let open: @MainActor @Sendable () -> Void
}

private struct SessionQueueLinkKey: EnvironmentKey {
    static let defaultValue: SessionQueueLink? = nil
}

extension EnvironmentValues {
    var sessionQueueLink: SessionQueueLink? {
        get { self[SessionQueueLinkKey.self] }
        set { self[SessionQueueLinkKey.self] = newValue }
    }
}

struct SessionFailureLabel<Title: View>: View {
    @Environment(\.sessionQueueLink) private var link
    @ViewBuilder let title: Title

    var body: some View {
        if let link {
            Button(action: link.open) {
                VStack(alignment: .leading, spacing: 1) {
                    title
                    Text(verbatim: link.count == 1 ? String(localized: "1 message waits") : String(localized: "\(link.count) messages wait"))
                        .boardFont(14).foregroundStyle(ZerosColor.secondary)
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows queued messages")
            .accessibilityIdentifier("waiting-messages")
        } else {
            title
        }
    }
}
