import SwiftUI
import ZerosCore

extension SessionModel {
    /// The setup's place above the message field: a line while it runs, a card when it failed.
    var setupStage: SetupWork.Stage? { canWrite ? work.setup.stage : nil }

    func showSetup() { present("setup") { SessionSetupSheet(model: self) } }

    func repairSetup() {
        let setup = work.setup
        guard !setup.giving else { return }
        setup.giving = true
        Task {
            defer { setup.giving = false }
            if let task = await setup.retryTask() { _ = await hand(over: task) }
        }
    }
}

/// The repository’s setup in a workspace that was just made: that it runs, with its time, or that it failed.
struct SessionSetupLine: SessionDockCard {
    let model: SessionModel
    private let compact: Bool

    init(model: SessionModel) { self.init(model: model, compact: false) }

    init(model: SessionModel, compact: Bool) {
        self.model = model
        self.compact = compact
    }

    static func isShown(_ model: SessionModel) -> Bool { model.setupStage != nil }

    var body: some View {
        switch model.setupStage {
        case .running(let since):
            running(since)
        case .failed: failed
        case nil: EmptyView()
        }
    }

    private func running(_ since: Date) -> some View {
        Button { model.showSetup() } label: {
            HStack(spacing: 6) {
                RunStream(phase: 0, since: model.animatesDock && model.backgroundRows.isEmpty ? since : nil, side: 14)
                Text("Setup")
                if !compact {
                    TimelineView(.periodic(from: since, by: 1)) { context in
                        let elapsed = Duration.seconds(max(0, context.date.timeIntervalSince(since).rounded(.down)))
                        Text(elapsed, format: .time(pattern: elapsed < .seconds(3_600) ? .minuteSecond : .hourMinuteSecond))
                            .boardFont(15, design: .monospaced).foregroundStyle(ZerosColor.secondary)
                    }
                    .accessibilityHidden(true)
                }
            }
        }
        .buttonStyle(SessionPillStyle())
        .accessibilityLabel("Setting up the workspace…")
        .accessibilityHint("Shows what the setup prints")
        .accessibilityIdentifier("session-setup")
    }

    private var failed: some View {
        SessionSmallCard {
            SessionFailureLabel {
                Text("The setup failed").boardFont(16, weight: .medium, relativeTo: .callout).foregroundStyle(ZerosColor.deletionText)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } button: {
            SessionCardActions {
                SessionCardButton(title: Text("Show"), small: true, id: "setup-show") { model.showSetup() }
                SessionCardButton(title: Text("Try again"), small: true, id: "setup-again") { model.repairSetup() }
                    .disabled(model.work.setup.giving)
            }
            .fixedSize()
        }
        .accessibilityIdentifier("session-setup-failed")
    }
}

/// What the setup prints, from below: the command, then its lines as they come.
struct SessionSetupSheet: View {
    let model: SessionModel
    @State private var tries = 0
    @State private var opened = Date()

    private var setup: SetupWork { model.work.setup }

    var body: some View {
        SessionSheet(title: String(localized: "Setup")) {
            Group {
                if setup.info != nil {
                    output
                } else if setup.asleep {
                    SessionAsleep(model: model) { tries += 1 }
                } else if setup.missed {
                    QuietScreen(line: "Couldn’t load the setup", button: "Try again") { tries += 1 }
                } else {
                    RunStream(phase: 0, since: opened).accessibilityElement().accessibilityLabel("Loading")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .task(id: "\(setup.repository ?? "")/\(tries)") { await setup.follow() }
    }

    private var output: some View {
        ScrollView {
            // The lines never change once they are printed, only the last ones.
            let lines = setup.lines
            LazyVStack(alignment: .leading, spacing: 3) {
                if let command = setup.info?.command, !command.isEmpty {
                    line("$ " + command, ZerosColor.ink).padding(.bottom, 5)
                }
                ForEach(lines.indices, id: \.self) { line(lines[$0], ZerosColor.secondary) }
                if lines.isEmpty, setup.stage == .failed { line(String(localized: "Nothing was printed"), ZerosColor.secondary) }
            }
            .padding(.horizontal, SessionMetrics.margin).padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)
        }
        // New lines come in at the end; whoever reads further up stays there.
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(.top, for: .alignment)
        .accessibilityIdentifier("setup-output")
    }

    private func line(_ text: String, _ color: Color) -> some View {
        Text(verbatim: text.isEmpty ? " " : text).boardFont(13, design: .monospaced, relativeTo: .footnote).foregroundStyle(color)
            .fixedSize(horizontal: false, vertical: true)
    }
}
