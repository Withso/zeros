import SwiftUI
import ZerosCore

/// A background task, opened: what it prints, live, and its stop.
struct SessionTaskSheet: View {
    let model: SessionModel
    /// As it was when the sheet opened: once it ends the workspace names it no more.
    let task: SessionTask
    @State private var output: SessionTaskOutput
    @Environment(\.scenePhase) private var scenePhase

    init(task: SessionTask, agent: String, model: SessionModel) {
        self.task = task
        self.model = model
        _output = State(initialValue: SessionTaskOutput(task: task.id, chatID: model.key.chatID, agent: agent,
                                                        executionID: model.chat.executionID, calls: model.bridge,
                                                        context: model.store.context))
    }

    private var asleep: Bool { model.listsAsleep }

    /// Whether the workspace still says that it runs. Nil while that isn't known.
    private var gone: SessionTaskOutput.Ending? {
        if asleep { return .stopped }
        guard !model.chat.tasks.contains(where: { $0.id == task.id }) else { return nil }
        return switch model.chat.background.run {
        case .unknown: nil
        case .asleep: .stopped
        case .live, .over: .finished
        }
    }

    private struct Reading: Equatable {
        let active: Bool
        let ended: Bool
    }

    var body: some View {
        SessionSheet(title: task.title, detents: [.fraction(0.62), .large]) {
            Group {
                if asleep {
                    SessionAsleep(model: model) {}
                } else {
                    SessionTaskSheetBody(task: model.chat.tasks.first { $0.id == task.id } ?? task, output: output)
                }
            }
            .toolbar { ToolbarItem(placement: .principal) { title } }
        }
        .onChange(of: gone, initial: true) { if let gone { output.end(gone) } }
        .task(id: Reading(active: scenePhase != .background && !asleep, ended: output.ending != nil)) {
            guard !asleep, scenePhase != .background, task.hasOutput else { return }
            await output.follow()
        }
    }

    private var title: some View {
        VStack(spacing: 0) {
            Text(verbatim: task.title).font(.headline).foregroundStyle(ZerosColor.ink)
            SessionTaskState(since: task.startedAt, ending: output.ending)
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("task-title")
    }
}

/// "Running for 2m 04s", "Finished", "Stopped".
private struct SessionTaskState: View {
    let since: Int?
    let ending: SessionTaskOutput.Ending?

    var body: some View {
        Group {
            switch ending {
            case .finished?: Text("Finished")
            case .stopped?: Text("Stopped")
            case nil:
                if let since {
                    TimelineView(.periodic(from: Date(timeIntervalSince1970: Double(since) / 1000), by: 1)) { context in
                        let time = Int((context.date.timeIntervalSince1970 * 1000).rounded()) - since
                        Text("Running for \(SessionTimeWords.text(milliseconds: time))").monospacedDigit()
                    }
                } else {
                    Text("Running")
                }
            }
        }
        .boardFont(12, relativeTo: .caption).foregroundStyle(ZerosColor.quiet)
    }
}

struct SessionTaskSheetBody: View {
    let task: SessionTask
    let output: SessionTaskOutput

    var body: some View {
        VStack(spacing: 14) {
            SessionTaskBox(task: task, output: output)
            if output.ending == nil, task.canStop { stop }
        }
        .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 16)
        .animation(.snappy(duration: 0.25), value: output.ending)
    }

    private var stop: some View {
        let waits = output.stop == .asked
        return VStack(spacing: 8) {
            if output.stop == .failed {
                Text("Couldn’t stop it. Try again.").boardFont(14).foregroundStyle(ZerosColor.deletionText)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("task-stop-failed")
            }
            SessionCardButton(title: Text("Stop this task").foregroundStyle(ZerosColor.deletionText), id: "task-stop") {
                Task { await output.stopTask() }
            }
            .opacity(waits ? 0 : 1).disabled(waits)
            .overlay {
                if waits {
                    SessionQueueLoader(side: 20).accessibilityElement().accessibilityLabel("Stopping")
                }
            }
        }
    }
}

/// The dark box with what was run and what it printed.
private struct SessionTaskBox: View {
    let task: SessionTask
    let output: SessionTaskOutput

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                if task.hasOutput { printed } else { words(task.summary) }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .sessionFollowsEnd(true)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black.opacity(0.3), in: .rect(cornerRadius: 20))
        .clipShape(.rect(cornerRadius: 20))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("task-output")
    }

    @ViewBuilder private var printed: some View {
        Text(SessionTaskColors.text(output.text, command: task.command, cut: output.cut))
            .font(.custom("GeistMono-Regular", size: 12.5, relativeTo: .footnote)).lineSpacing(4)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        if output.unreadable {
            words(String(localized: "This agent can’t show what its tasks print"))
        } else if output.isRead, output.text.lines.isEmpty {
            words(nil)
        } else if !output.isRead, output.ending == nil {
            SessionQueueLoader(side: 14).accessibilityElement().accessibilityLabel("Loading")
        }
    }

    private func words(_ text: String?) -> some View {
        Text(verbatim: text ?? String(localized: "No output yet")).boardFont(15).foregroundStyle(ZerosColor.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("task-words")
    }
}

/// Puts the frames' colours on what a task printed.
enum SessionTaskColors {
    static func text(_ output: SessionTaskText, command: String?, cut: Bool) -> AttributedString {
        var lines: [AttributedString] = []
        if let command { lines.append(piece("$ ", .quiet) + piece(command, .plain)) }
        if cut { lines.append(piece("…", .quiet)) }
        lines += output.lines.map { $0.reduce(into: AttributedString()) { $0 += piece($1.text, $1.tone) } }
        var whole = AttributedString()
        for (index, line) in lines.enumerated() {
            if index > 0 { whole += AttributedString("\n") }
            whole += line
        }
        return whole
    }

    private static func piece(_ text: String, _ tone: SessionTaskText.Tone) -> AttributedString {
        var piece = AttributedString(text)
        piece.foregroundColor = switch tone {
        case .plain: ZerosColor.ink
        case .quiet: ZerosColor.quiet
        case .good: ZerosColor.additionText
        case .bad: ZerosColor.deletionText
        }
        return piece
    }
}

extension SessionModel {
    /// Opens a background task as a sheet, while the workspace names it.
    func open(task id: String) {
        guard let agent = store.savedAgent, let task = chat.tasks.first(where: { $0.id == id }) else { return }
        present("task-" + id) { [weak self] in
            if let self { SessionTaskSheet(task: task, agent: agent, model: self) }
        }
    }
}
