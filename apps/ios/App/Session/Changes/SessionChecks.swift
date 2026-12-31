import SwiftUI
import ZerosCore

struct SessionChecks: View {
    let model: SessionModel
    let pull: PullRequestWork
    @State private var folded: Set<GroupName> = [.skipped]
    @State private var opened: Int?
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
                                    row(line)
                                    if let job = line.job, opened == job, let revision = pull.reviewRevision {
                                        CheckLogView(model: model, pull: pull, line: line, revision: revision, job: job)
                                            .id(job)
                                    }
                                }
                            }
                        }
                    }
                }
            }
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

    private func row(_ line: SessionCheckLine) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(spacing: 10))
        return Button {
            if let job = line.job { opened = opened == job ? nil : job }
            else if let url = line.page { openURL(url) }
        } label: {
            HStack(spacing: 10) {
                mark(line).frame(width: 20)
                layout {
                    Text(verbatim: line.name).foregroundStyle(ZerosColor.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let time = line.time { Text(verbatim: time).font(.subheadline).monospacedDigit() }
                }
                if let job = line.job {
                    Image(systemName: opened == job ? "chevron.down" : "chevron.right").font(.caption)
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

    @ViewBuilder private func mark(_ line: SessionCheckLine) -> some View {
        switch line.outcome {
        case .passed: Image("lucide-check").foregroundStyle(ZerosColor.additionText)
        case .failed: Image("lucide-x").foregroundStyle(ZerosColor.deletionText)
        case .skipped: Image(systemName: "minus.circle")
        case .running: Image(systemName: "circle.dotted")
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
    var text: String { lines.map(\.text).joined(separator: "\n") }

    init(_ raw: String) {
        let clean = raw.replacingOccurrences(of: #"(?m)^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z "#,
                                             with: "", options: .regularExpression)
        var parts = clean.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        if parts.last?.isEmpty == true { parts.removeLast() }
        lines = parts.map { part in
            let lower = part.lowercased()
            return Line(text: String(part), error: lower.contains("error:") || lower.contains("##[error]") ||
                        lower.contains("::error") || lower.contains(" failed") ||
                        lower.contains("process completed with exit code") && !lower.hasSuffix(" 0."))
        }
    }
}

private struct CheckLogView: View {
    let model: SessionModel
    let pull: PullRequestWork
    let line: SessionCheckLine
    let revision: ReviewRevision
    let job: Int
    @State private var output: CheckOutput?
    @State private var reason: String?
    @State private var truncated = false
    @State private var finished = false
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                if let output {
                    Text("\(output.lines.count) lines").font(.footnote.monospaced())
                }
                Spacer()
                if let page = line.page {
                    Button { openURL(page) } label: { Image("lucide-arrow-up-right").frame(width: 44, height: 44) }
                        .accessibilityLabel("Open on GitHub")
                }
                if let output {
                    Button { SessionClipboard.copy(output.text) } label: { Image("lucide-copy").frame(width: 44, height: 44) }
                        .accessibilityLabel("Copy log")
                }
            }
            .foregroundStyle(ZerosColor.secondary).padding(.leading, 16)
            if let reason = reason ?? line.reason {
                Text(verbatim: reason).font(.footnote).foregroundStyle(ZerosColor.deletionText).padding(.horizontal, 16)
            }
            if truncated { Text("Earlier lines omitted").font(.footnote).padding(.horizontal, 16) }
            if let output {
                ScrollView([.vertical, .horizontal]) {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(output.lines.indices, id: \.self) { index in
                            let row = output.lines[index]
                            Text(verbatim: row.text.isEmpty ? " " : row.text)
                                .foregroundStyle(row.error ? ZerosColor.deletionText : ZerosColor.ink)
                        }
                    }
                    .boardFont(12.5, design: .monospaced, relativeTo: .footnote)
                    .padding(.horizontal, 16)
                }
                .defaultScrollAnchor(line.outcome == .failed ? .bottomLeading : .topLeading, for: .initialOffset)
                .frame(height: 288)
            } else if finished || !model.scope.chats.online {
                Text("Log unavailable").padding(.horizontal, 16)
            } else { SessionSheetLoader().frame(height: 44) }
        }
        .padding(.bottom, 12).background(Color(uiColor: .secondarySystemGroupedBackground))
        .task(id: model.scope.chats.online) { await read() }
    }

    private func read() async {
        guard model.scope.chats.online, pull.reviewRevision == revision else { return }
        let transport = model.store.transport, key = pull.workspace, number = revision.number, repository = pull.repository
        async let log: CloudGithubReply<CloudCheckLog>? = try? transport.github(key, .log(number, job: job, repository: repository))
        var annotation: CloudGithubReply<CloudCheckAnnotations>?
        if line.outcome == .failed {
            annotation = try? await transport.github(key, .annotations(number, job: job, repository: repository))
        }
        let reply = await log
        let result = await Self.parse(reply?.result.log)
        guard !Task.isCancelled, pull.reviewRevision == revision, !pull.missed,
              pull.checks?.checks.contains(where: { $0.rerunnable == true && $0.checkRunId == job }) == true else { return }
        if annotation?.authority == revision.authority { reason = annotation?.result.reason }
        if reply?.authority == revision.authority {
            output = result
            truncated = reply?.result.truncated == true && output != nil
        }
        finished = true
    }

    @concurrent private nonisolated static func parse(_ raw: String?) async -> CheckOutput? {
        guard let raw, !raw.isEmpty else { return nil }
        return CheckOutput(raw)
    }
}
