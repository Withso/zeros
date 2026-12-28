import SwiftUI
import ZerosCore

extension SessionModel {
    /// The setup's place above the message field: a line while it runs, a card when it failed.
    var setupStage: SetupWork.Stage? {
        guard canWrite, let stage = work.setup.stage else { return nil }
        return stage == .failed && !work.setup.retried && wroteSinceSetup ? nil : stage
    }

    /// As every card about a trouble, the setup's goes with the next message. A chat started later never shows it.
    private var wroteSinceSetup: Bool {
        guard let ended = work.setup.endedAt else { return false }
        if case .integer(let started)? = workspaces.session(key)?.fields["createdAt"], started > ended { return true }
        // Until the chat is here nobody knows, and a card that comes and goes at once is worse than one that comes late.
        guard let entries = page?.groups.reversed().lazy.flatMap(\.entries) else { return true }
        return entries.contains { $0.isUser && ($0.createdAt ?? 0) > ended }
    }

    func showSetup() { present("setup") { SessionSetupSheet(model: self) } }

    func repairSetup() {
        let setup = work.setup
        guard !setup.giving else { return }
        setup.giving = true
        Task {
            defer { setup.giving = false }
            if await setup.retryNeedsAgent(), await hand(over: await setup.task()) { setup.handOver() }
        }
    }
}

/// The repository’s setup in a workspace that was just made: that it runs, with its time, or that it failed.
struct SessionSetupLine: SessionDockCard {
    let model: SessionModel

    static func isShown(_ model: SessionModel) -> Bool { model.setupStage != nil }

    var body: some View {
        switch model.setupStage {
        case .running(let since):
            running(since).task(id: since) {
                if model.work.setup.retried { await model.work.setup.follow() }
            }
        case .failed: failed
        case nil: EmptyView()
        }
    }

    private func running(_ since: Date) -> some View {
        Button { model.showSetup() } label: {
            HStack(spacing: 10) {
                RunStream(phase: 0, since: since, side: 14).accessibilityHidden(true)
                Text("Setting up the workspace…").boardFont(16, relativeTo: .callout).foregroundStyle(ZerosColor.ink)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                TimelineView(.periodic(from: since, by: 1)) { context in
                    let elapsed = Duration.seconds(max(0, context.date.timeIntervalSince(since).rounded(.down)))
                    Text(elapsed, format: .time(pattern: elapsed < .seconds(3_600) ? .minuteSecond : .hourMinuteSecond))
                        .boardFont(13, design: .monospaced, relativeTo: .footnote).foregroundStyle(ZerosColor.secondary)
                }
                .accessibilityHidden(true)
                Image("lucide-chevron-right").boardFont(12, relativeTo: .footnote).foregroundStyle(ZerosColor.secondary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 16).padding(.vertical, 15)
        }
        .buttonStyle(SessionPillStyle(radius: 25))
        .accessibilityHint("Shows what the setup prints")
        .accessibilityIdentifier("session-setup")
    }

    private var failed: some View {
        SessionSmallCard {
            Text("The setup failed").boardFont(16, weight: .medium, relativeTo: .callout).foregroundStyle(ZerosColor.deletionText)
                .fixedSize(horizontal: false, vertical: true)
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
        .task(id: tries) { await setup.follow() }
    }

    private var output: some View {
        ScrollView {
            // The lines never change once they are printed, only the last ones.
            LazyVStack(alignment: .leading, spacing: 3) {
                if let command = setup.info?.command, !command.isEmpty {
                    line("$ " + command, ZerosColor.ink).padding(.bottom, 5)
                }
                ForEach(setup.lines.indices, id: \.self) { line(setup.lines[$0], ZerosColor.secondary) }
                if setup.lines.isEmpty, setup.stage == .failed { line(String(localized: "Nothing was printed"), ZerosColor.secondary) }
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
