import SwiftUI

extension SessionModel {
    /// The steps of a group, from below.
    func open(steps work: SessionWork) {
        present("steps-" + work.id) { [weak self] in
            if let self { SessionStepsSheet(work: work, model: self) }
        }
    }
}

nonisolated extension SessionPage {
    /// A group by its id, wherever it stands: at work, in the chat, or on a helper's page.
    func work(_ id: String) -> SessionWork? {
        if let work = Self.work(id, in: items, live) { return work }
        return helpers.values.lazy.compactMap { Self.work(id, in: $0.items, $0.live) }.first
    }

    /// From the end, since the groups you open are mostly the newest.
    private static func work(_ id: String, in items: [SessionItem], _ live: SessionLive?) -> SessionWork? {
        if let work = live?.work, work.id == id { return work }
        for case .work(let work) in items.reversed() where work.id == id { return work }
        return nil
    }
}

/// A group of steps from below. It reads the group anew with each change of the chat, so it goes on while the agent works
/// and stays as it is when the group ends.
struct SessionStepsSheet: View {
    let model: SessionModel
    /// The group as it was last. It stays when the chat has it no longer.
    @State private var last: SessionWork
    @State private var state = SessionStepsState()

    init(work: SessionWork, model: SessionModel) {
        self.model = model
        _last = State(initialValue: work)
    }

    var body: some View {
        let work = model.chat.page?.work(last.id) ?? last
        SessionSheet(title: model.turnChanges[work.id]?.title ?? work.title) {
            SessionStepsList(work: work, model: model, state: state)
        }
        .presentationBackground(Color("bg3"))
        .onChange(of: work) { _, now in last = now }
    }
}

private struct SessionStepsList: View {
    let work: SessionWork
    let model: SessionModel
    let state: SessionStepsState
    /// The sheet goes along with the newest step until you scroll away from it.
    @State private var follows: Bool
    /// How much of the list shows at once.
    @State private var visible: CGFloat = 0
    @State private var limit = SessionScrollLimit()
    @Environment(\.accessibilityReduceMotion) private var reduced

    init(work: SessionWork, model: SessionModel, state: SessionStepsState) {
        self.work = work
        self.model = model
        self.state = state
        _follows = State(initialValue: work.isRunning)
    }

    private var motion: Animation? { reduced ? nil : .snappy(duration: 0.28) }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if let totals = model.turnChanges[work.id] {
                        SessionTurnChanges(totals: totals, model: model)
                            .padding(.horizontal, SessionMetrics.margin).padding(.vertical, 8)
                    }
                    ForEach(work.steps) { step in
                        row(step).id(step.id)
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { reveal(step.id, $0, reader) }
                    }
                }
                .padding(.bottom, 24)
            }
            .accessibilityIdentifier("steps-sheet")
            .scrollEdgeEffectStyle(.soft, for: .top)
            .overlay { SessionTitleGround(color: Color("bg3")) }
            .defaultScrollAnchor(work.isRunning ? .bottom : .top, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height } action: { visible = $1 }
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { old, new in
                guard new > old, old > 0, follows, work.isRunning, let newest = work.steps.last, limit.allows() else { return }
                withAnimation(motion) { reader.scrollTo(newest.id, anchor: .bottom) }
            }
            // Only your own finger leaves the newest step, and comes back to it.
            .onScrollPhaseChange { old, phase, context in
                if phase == .interacting { follows = false }
                if phase == .idle, old == .interacting || old == .decelerating {
                    follows = context.geometry.seen >= context.geometry.contentSize.height - 24
                }
            }
        }
    }

    private func row(_ step: SessionStep) -> some View {
        SessionStepView(step: step, isLast: step.id == work.steps.last?.id, boxes: state.boxes[step.id], model: model,
                        tap: { tap(step) }, unfold: { box in Task { await state.unfold(box, of: step, with: motion) } })
            // New output while the step is open.
            .task(id: step) { await state.update(step) }
    }

    private func tap(_ step: SessionStep) {
        if let helper = step.helper(in: model.chat.page) {
            model.sheet = nil
            model.open(helper: helper)
        } else if state.isOpen(step.id) {
            state.close(step.id, with: motion)
        } else {
            // The newest step of a group at work opens at its end, which goes on. Any other one comes into view.
            if !(follows && work.isRunning && step.id == work.steps.last?.id) {
                follows = false
                state.revealing = step.id
            }
            Task { await state.open(step, with: motion) }
        }
    }

    /// Moves the list just as far as it takes to see a step you opened, or to its row when it is higher than the sheet.
    private func reveal(_ id: String, _ height: CGFloat, _ reader: ScrollViewProxy) {
        guard state.revealing == id, state.isOpen(id) else { return }
        state.revealing = nil
        withAnimation(motion) { reader.scrollTo(id, anchor: height > visible ? .top : nil) }
    }
}

nonisolated extension SessionWork {
    var isRunning: Bool { steps.contains { $0.state == .running } }
}

nonisolated extension SessionStep {
    /// The id of the helper this step started, when it has a page of its own.
    func helper(in page: SessionPage?) -> String? {
        guard kind == .helper, let page else { return nil }
        return [id, row.fields["toolCallId"]?.text].lazy.compactMap { $0 }.first { page.helpers[$0] != nil }
    }
}
