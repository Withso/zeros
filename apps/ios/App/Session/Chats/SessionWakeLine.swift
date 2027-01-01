import SwiftUI
import ZerosCore

/// Right above the message field while the workspace sleeps: the button that wakes it, then that it wakes, or why it didn't.
struct SessionWakeLine: SessionDockCard {
    let model: SessionModel
    private let short: Bool

    init(model: SessionModel) { self.init(model: model, short: false) }

    init(model: SessionModel, short: Bool) {
        self.model = model
        self.short = short
    }

    /// The list of "@", "/" and "#" has the button itself.
    static func isShown(_ model: SessionModel) -> Bool {
        model.wakeStage != nil && model.field.picking?.isOpen != true && !isSaid(by: model.desk.queue)
    }

    /// A message that waits for the workspace says so itself, and its button wakes the workspace and sends it. So there is
    /// only ever one button, and one place that says what went wrong.
    private static func isSaid(by queue: SendQueueFace?) -> Bool {
        guard let wait = queue?.wait else { return false }
        return wait == .workspace || wait == .refused(ChatSendQueue.startFailed) || wait == .refused("workspace_unavailable")
    }

    var body: some View {
        VStack(spacing: 0) {
            switch model.wakeStage {
            case .asleep: button
            case .waiting:
                Text(verbatim: short ? String(localized: "Waiting") : waiting).boardFont(15).foregroundStyle(ZerosColor.secondary)
                    .lineLimit(1).fixedSize().accessibilityLabel(Text(verbatim: waiting))
                    .padding(.horizontal, 15).frame(minHeight: 40)
                    .background { SessionCardGlass(radius: 20) }.frame(minHeight: 44)
                    .accessibilityIdentifier("session-wake-words")
            case .failed:
                SessionFailureLabel { SessionLargeWords { words(failure, ZerosColor.deletionText) } }.padding(.bottom, 8)
                button
            case .closed: SessionFailureLabel { SessionLargeWords { words(failure, ZerosColor.deletionText) } }
            case nil: EmptyView()
            }
        }
        .onChange(of: spoken, initial: true) { _, spoken in
            if let spoken { AccessibilityNotification.Announcement(spoken).post() }
        }
    }

    private var waiting: String { String(localized: "Waiting for workspace") }
    private var failure: String { model.startFailure ?? String(localized: "The workspace didn’t start") }

    private var spoken: String? {
        switch model.wakeStage {
        case .waiting: waiting
        case .failed, .closed: failure
        case .asleep, nil: nil
        }
    }

    private var button: some View {
        Button { Task { _ = await model.wake(alerts: false) } } label: {
            Text(short ? "Wake" : model.wakeTitle).fontWeight(.bold)
        }
        .buttonStyle(SessionPillStyle())
        .accessibilityLabel(model.wakeTitle)
        .accessibilityIdentifier("session-wake")
    }

    /// As high as the button, so that nothing moves from the tap until the workspace runs.
    private func words(_ words: String, _ color: Color) -> some View {
        Text(verbatim: words).font(.callout).foregroundStyle(color)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 44)
            .accessibilityIdentifier("session-wake-words")
    }
}

enum SessionWakeStage: Equatable {
    case asleep, waiting, failed
    /// It failed, and starting it again can't help.
    case closed
}

extension SessionModel {
    var wakeTitle: LocalizedStringKey { row?.wakesOnUseUntil == nil ? "Start" : "Wake workspace" }
    var wakingLine: LocalizedStringResource { row?.wakesOnUseUntil == nil ? "Starting the workspace" : "Waiting for workspace" }

    /// Why it didn't start the last time, for a place with the button that tries again.
    var startFailure: String? { work.starting ? nil : SessionStartFailure.words(row) }

    /// What stands above the message field. Nil without the sleep rules, while the workspace runs, and while using the
    /// field still wakes it.
    var wakeStage: SessionWakeStage? {
        guard canWrite, let row, let rule = row.wakesOnUseUntil else { return nil }
        if work.starting { return .waiting }
        switch row.state {
        case .known(.creating), .known(.starting): return .waiting
        case .known(.failed): return row.recoverable == true ? .failed : startFailure == nil ? nil : .closed
        case .known(.stopped):
            if work.failedStart == row.updatedAt || startFailure != nil { return .failed }
            if let usesUntil, usesUntil > Date(), work.useEnded != rule { return nil }
            return .asleep
        default: return nil
        }
    }

    /// Until when using the message field wakes the workspace. Nil when only the button does.
    private var usesUntil: Date? {
        guard case .until(let time)? = row?.wakesOnUseUntil else { return nil }
        return CloudWorkspaceDocument.instant(time)
    }

    func typed(_ previous: ComposerText, _ next: ComposerText) {
        guard isAsleep, row?.wakesOnUseUntil != nil, let change = previous.change(to: next),
              !change.text.string.isEmpty else { return }
        draftInserted()
    }

    private var canWakeDraft: Bool {
        canWrite && isAsleep && row?.wakesOnUseUntil != nil && !work.starting &&
            work.failedStart != row?.updatedAt && startFailure == nil
    }

    func draftInserted() {
        guard canWakeDraft else { return }
        Task {
            // Typing can beat the saved draft. Check the row again once its wake time is known.
            await composer.load()
            guard canWakeDraft, composer.claimDraftWake() else { return }
            _ = await wake(alerts: false)
        }
    }

    /// You tapped the message field. A tap just before the button came still counts.
    func useField() {
        guard canWrite, isAsleep, !work.starting, let until = usesUntil, until.timeIntervalSinceNow > -2 else { return }
        Task { _ = await wake(alerts: false) }
    }

    /// Brings the button at the moment using the field stops waking the workspace.
    func waitForUseToEnd() async {
        let rule = row?.wakesOnUseUntil
        guard let until = usesUntil else { return }
        // Its clock also runs while the app sleeps, so the button is there as soon as the app is back.
        do { try await Task.sleep(for: .seconds(max(0, until.timeIntervalSinceNow))) } catch { return }
        work.useEnded = rule
    }
}
