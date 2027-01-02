import Observation
import SwiftUI
import ZerosCore

struct SessionChecks: View {
    let model: SessionModel
    let pull: PullRequestWork
    @State private var folded: Set<GroupName> = [.skipped]
    @State private var opened: (job: Int, id: UUID)?
    @State private var viewport: CGFloat = 0
    @State private var since = Date()
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.openURL) private var openURL

    private enum GroupName: String, CaseIterable {
        case failed, running, passed, skipped

        var title: String {
            switch self {
            case .failed: String(localized: "Failed")
            case .running: String(localized: "Running")
            case .passed: String(localized: "Passed")
            case .skipped: String(localized: "Skipped")
            }
        }

        init(_ line: SessionCheckLine) {
            switch line.outcome {
            case .failed: self = .failed
            case .running, .queued, .waiting: self = .running
            case .passed: self = .passed
            case .skipped: self = .skipped
            }
        }
    }

    var body: some View {
        let lines = SessionCheckLine.all(pull.checks, now: Date())
        let running = lines.first { $0.outcome == .running }?.id
        if lines.isEmpty {
            if !model.scope.chats.online { QuietScreen(line: "You’re offline") }
            else if pull.checks == nil || pull.checks?.partial != nil {
                QuietScreen(line: "Couldn’t load checks", button: "Try again") { Task { await pull.read(again: true, details: true) } }
            } else { QuietScreen(line: "No checks yet") }
        } else {
            ScrollView {
                LazyVStack(spacing: 0) {
                    if pull.checks?.partial != nil {
                        Text("Some checks may be missing").foregroundStyle(ZerosColor.secondary)
                    }
                    ForEach(GroupName.allCases, id: \.self) { group in
                        let rows = lines.filter { GroupName($0) == group }
                        if !rows.isEmpty {
                            header(group, rows.count)
                            if !folded.contains(group) {
                                ForEach(rows) { line in
                                    row(line, moving: running == line.id)
                                    if let job = line.job, let opened, opened.job == job, let revision = pull.reviewRevision {
                                        if model.canReadLog(for: pull) && pull.hasLog(job, at: revision) {
                                            CheckLogView(model: model, pull: pull, line: line, revision: revision, job: job,
                                                         height: min(288, max(120, viewport - 190)))
                                                .id(opened.id)
                                        } else {
                                            Text("Log unavailable").foregroundStyle(ZerosColor.secondary).padding()
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .onGeometryChange(for: CGFloat.self) {
                $0.size.height - $0.safeAreaInsets.top - $0.safeAreaInsets.bottom
            } action: { viewport = $0 }
            .onChange(of: pull.reviewRevision) { opened = nil }
            .refreshable { if model.scope.chats.online { await pull.read(again: true, details: true) } }
        }
    }

    private func header(_ group: GroupName, _ count: Int) -> some View {
        Button {
            if !folded.insert(group).inserted { folded.remove(group) }
        } label: {
            HStack(spacing: 7) {
                Text(verbatim: group.title).fontWeight(.semibold)
                Text(verbatim: String(count))
                Image(systemName: folded.contains(group) ? "chevron.right" : "chevron.down").font(.caption2)
            }
            .font(.subheadline).foregroundStyle(ZerosColor.secondary)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.horizontal, 16).contentShape(.rect)
        }
        .padding(.top, 6)
        .accessibilityValue(folded.contains(group) ? "Collapsed" : "Expanded")
        .accessibilityIdentifier("group-" + group.rawValue)
    }

    private func row(_ line: SessionCheckLine, moving: Bool) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(spacing: 10))
        return Button {
            if let job = line.job { opened = opened?.job == job ? nil : (job: job, id: UUID()) }
            else if let url = line.page { openURL(url) }
        } label: {
            HStack(spacing: 10) {
                mark(line, moving: moving).frame(width: 20)
                layout {
                    Text(verbatim: line.name).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let time = line.time { Text(verbatim: time).font(.subheadline).monospacedDigit() }
                }
                if let job = line.job {
                    Image(systemName: opened?.job == job ? "chevron.down" : "chevron.right").font(.caption)
                } else if line.page != nil { Image(systemName: "arrow.up.right").font(.footnote) }
            }
            .foregroundStyle(ZerosColor.secondary)
            .padding(.horizontal, 16).frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain)
        .disabled(line.job == nil && line.page == nil)
        .accessibilityLabel(Text(verbatim: line.spoken))
        .accessibilityIdentifier(line.job.map { "check-job-\($0)" } ?? "check-external")
    }

    @ViewBuilder private func mark(_ line: SessionCheckLine, moving: Bool) -> some View {
        switch line.outcome {
        case .passed: Image("lucide-check").foregroundStyle(ZerosColor.additionText)
        case .failed: Image("lucide-x").foregroundStyle(ZerosColor.deletionText)
        case .skipped: Image(systemName: "minus.circle")
        case .running: RunStream(phase: 0, since: moving ? since : nil, side: 16)
        case .queued: Image("lucide-circle")
        case .waiting: Image("lucide-clock-4")
        }
    }
}

nonisolated struct CheckOutput: Sendable {
    struct Line: Sendable {
        let text: String
        let error: Bool
    }
    let lines: [Line]
    let longest: String
    var text: String { lines.map(\.text).joined(separator: "\n") }

    init(_ raw: String) {
        // GitHub writes every line with its time, commands in terminal colors, and a pair of marks around each step.
        let clean = [#"\x1B\[[0-9;?]*[ -/]*[@-~]"#, #"(?m)^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z "#,
                     #"(?m)^##\[endgroup\].*(?:\r?\n|$)"#, #"(?m)^##\[(?:group|warning|notice|debug|command|section)\]"#]
            .reduce(raw) { $0.replacingOccurrences(of: $1, with: "", options: .regularExpression) }
        var parts = clean.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        if parts.last?.isEmpty == true { parts.removeLast() }
        lines = parts.map { part in
            let lower = part.lowercased()
            let text = part.hasPrefix("##[error]") ? part.dropFirst("##[error]".count) : part
            return Line(text: String(text), error: lower.contains("error:") || lower.contains("##[error]") ||
                        lower.contains("::error") || lower.contains(" failed") ||
                        lower.contains("process completed with exit code") && !lower.hasSuffix(" 0."))
        }
        longest = lines.lazy.map { (text: $0.text, count: $0.text.count) }.max { $0.count < $1.count }?.text ?? ""
    }
}

private struct CheckLogView: View {
    let model: SessionModel
    let pull: PullRequestWork
    let line: SessionCheckLine
    let revision: ReviewRevision
    let job: Int
    let height: CGFloat
    @State private var log = CheckLogRead()
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                if let output = log.output {
                    Text("\(output.lines.count) lines").font(.footnote.monospaced())
                }
                Spacer()
                if let page = line.page {
                    Button { openURL(page) } label: { Image("lucide-arrow-up-right").frame(width: 44, height: 44) }
                        .accessibilityLabel("Open on GitHub")
                }
                if let output = log.output {
                    Button { SessionClipboard.copy(output.text) } label: { Image("lucide-copy").frame(width: 44, height: 44) }
                        .accessibilityLabel("Copy log")
                }
            }
            .foregroundStyle(ZerosColor.secondary).padding(.leading, 16)
            if let reason = log.reason ?? (log.output == nil ? nil : line.reason), !reason.isEmpty {
                Text(verbatim: reason).boardFont(12.5, design: .monospaced, relativeTo: .footnote).foregroundStyle(ZerosColor.deletionText)
                    .lineLimit(log.output == nil ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 16).padding(.bottom, 10)
            }
            if log.truncated { Text("Earlier lines omitted").font(.footnote).padding(.horizontal, 16) }
            if let output = log.output {
                CheckLogLines(output: output, failed: line.outcome == .failed)
                    .frame(height: height)
            } else if log.finished {
                Text("Log unavailable").padding(.horizontal, 16)
            } else { Text("Loading").foregroundStyle(ZerosColor.secondary).padding(.horizontal, 16).frame(minHeight: 44) }
        }
        .padding(.bottom, 12).background(Color(uiColor: .secondarySystemGroupedBackground))
        .task {
            await log.load(pull, revision: revision, job: job, failed: line.outcome == .failed,
                           transport: model.store.transport) { model.canReadLog(for: pull) }
        }
        .task(id: log.finished) {
            guard !log.finished else { return }
            do { try await Task.sleep(for: .seconds(20)) } catch { return }
            log.expire()
        }
    }
}

private struct CheckLogLines: View {
    let output: CheckOutput
    let failed: Bool
    @State private var position: ScrollPosition
    @State private var widestLine: CGFloat = 0

    init(output: CheckOutput, failed: Bool) {
        self.output = output
        self.failed = failed
        _position = State(initialValue: ScrollPosition(edge: failed ? .bottom : .top))
    }

    var body: some View {
        GeometryReader { viewport in
            ScrollView(.horizontal) {
                // Size the vertical viewport in the first layout. A two-axis lazy stack can lose
                // its opening edge when the measured line width arrives after layout.
                Text(verbatim: output.longest)
                    .fixedSize().hidden()
                    .padding(.horizontal, 16)
                    .frame(minWidth: max(viewport.size.width, widestLine), minHeight: viewport.size.height)
                    .overlay { lines }
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
        .boardFont(12.5, design: .monospaced, relativeTo: .footnote)
    }

    private var lines: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
                ForEach(output.lines.indices, id: \.self) { index in
                    let row = output.lines[index]
                    Text(verbatim: row.text.isEmpty ? " " : row.text)
                        .lineLimit(1).fixedSize()
                        .foregroundStyle(row.error ? ZerosColor.deletionText : ZerosColor.ink)
                        .padding(.horizontal, 16)
                        // A line with tabs can fit in landscape and overflow in portrait
                        // without reporting a new width when the phone turns.
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { measured in
                            if measured > widestLine { widestLine = measured }
                        }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .scrollPosition($position)
        .defaultScrollAnchor(failed && !position.isPositionedByUser ? .bottom : .top, for: .sizeChanges)
        .defaultScrollAnchor(.topLeading, for: .alignment)
        .accessibilityIdentifier("check-log")
    }
}

private extension SessionModel {
    func canReadLog(for pull: PullRequestWork) -> Bool {
        guard let row, scope.chats.online, scope.organization()?.workspaceCapabilities.cloud == true,
              scope.authorizes(.workspace(workspace)), pull.workspace == workspace, work.pulls.contains(where: { $0 === pull }),
              pull.authority?.fields["repository"] == .string(pull.repository ?? row.repository) else { return false }
        if let name = pull.repository { return row.repositories?.contains { $0.repository == name } == true }
        return true
    }
}

extension PullRequestWork {
    func hasLog(_ job: Int, at revision: ReviewRevision) -> Bool {
        !missed && checksCurrent && authority != nil && reviewRevision == revision &&
            checks?.checks.contains { $0.rerunnable == true && $0.checkRunId == job } == true
    }
}

@MainActor @Observable
final class CheckLogRead {
    private(set) var output: CheckOutput?
    private(set) var reason: String?
    private(set) var truncated = false
    private(set) var finished = false

    func expire() { finished = true }

    func load(_ pull: PullRequestWork, revision: ReviewRevision, job: Int, failed: Bool,
              transport: any WorkspaceActions, allowed: () -> Bool) async {
        defer { finished = true }
        guard !finished, !Task.isCancelled, allowed(), pull.hasLog(job, at: revision) else { return }
        let key = pull.workspace, number = revision.number, repository = pull.repository
        do {
            async let log: CloudGithubReply<CloudCheckLog> = transport.github(key, .log(number, job: job, repository: repository))
            var annotation: CloudGithubReply<CloudCheckAnnotations>?
            if failed {
                // Only the reason above the log: without it the log still shows.
                annotation = try? await transport.github(key, .annotations(number, job: job, repository: repository))
            }
            let reply = try await log
            guard reply.authorityCurrent, reply.authority == revision.authority,
                  annotation == nil || (annotation?.authorityCurrent == true && annotation?.authority == revision.authority) else { return }
            let result = await Self.parse(reply.result.log)
            guard !finished, !Task.isCancelled, allowed(), pull.hasLog(job, at: revision) else { return }
            reason = annotation?.result.reason
            output = result
            truncated = reply.result.truncated && result != nil
        } catch { return }
    }

    @concurrent private nonisolated static func parse(_ raw: String?) async -> CheckOutput? {
        guard let raw, !raw.isEmpty else { return nil }
        return CheckOutput(raw)
    }
}
