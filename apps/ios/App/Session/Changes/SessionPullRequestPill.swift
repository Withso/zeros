import SwiftUI
import ZerosCore

nonisolated struct SessionPillLines: Equatable, Sendable {
    let added: Int?
    let removed: Int?
    static let none = Self(added: nil, removed: nil)

    init(added: Int?, removed: Int?) {
        self.added = added.flatMap { $0 > 0 ? $0 : nil }
        self.removed = removed.flatMap { $0 > 0 ? $0 : nil }
    }

    init(_ changes: WorkspaceChanges?) {
        func total(_ side: KeyPath<ChangedFile, Int?>) -> Int? {
            guard let changes else { return nil }
            var sum = 0
            for folder in changes.folders {
                for file in folder.files {
                    guard let n = file[keyPath: side], n >= 0, n <= Int.max - sum else { return nil }
                    sum += n
                }
            }
            return sum
        }
        self.init(added: total(\.additions), removed: total(\.deletions))
    }

    static func short(_ count: Int) -> String {
        guard count >= 10_000 else { return count.formatted() }
        let thousands = (Double(count) / 1000).formatted(.number.precision(.fractionLength(0...1)))
        return String(localized: "\(thousands)k")
    }

    var spoken: String {
        var parts: [String] = []
        if let added { parts.append(added == 1 ? String(localized: "1 line added") : String(localized: "\(added) lines added")) }
        if let removed { parts.append(removed == 1 ? String(localized: "1 line removed") : String(localized: "\(removed) lines removed")) }
        return parts.joined(separator: ", ")
    }
}

nonisolated struct SessionStatusPill {
    let number: Int?
    let words: String
    let tone: SessionPullRequestFace.Tone
    let lines: SessionPillLines

    init(files: Int, lines: SessionPillLines) {
        number = nil
        words = files == 1 ? String(localized: "1 file") : String(localized: "\(files) files")
        tone = .quiet
        self.lines = lines
    }

    init(_ stage: PullRequestStage, number: Int?, base: String, lines: SessionPillLines, afterMerge: SessionPillLines = .none) {
        self.number = number
        let face = SessionPullRequestFace.of(stage, number: number, base: base)
        tone = face.tone
        words = switch stage {
        case .draft: String(localized: "Draft")
        case .open, .checking: String(localized: "Open")
        case .pending: String(localized: "Checks running")
        case .waitingForApproval: String(localized: "Checks need approval")
        case .blocked: String(localized: "Blocked")
        case .failed: String(localized: "Checks failed")
        default: face.words
        }
        switch stage {
        case .merged: self.lines = afterMerge
        case .closed, .failed, .conflicts, .notMergeable, .waitingForApproval: self.lines = .none
        default: self.lines = lines
        }
    }
}

struct SessionPullRequestPill: SessionDockCard {
    let model: SessionModel
    private let fit: SessionPillFit

    init(model: SessionModel) { self.init(model: model, fit: .full) }

    init(model: SessionModel, fit: SessionPillFit) {
        self.model = model
        self.fit = fit
    }

    static func isShown(_ model: SessionModel) -> Bool {
        let sender = model.store.sender
        // Stop covers the live turn and an accepted send before the account stream catches up.
        guard !sender.canStop else { return false }
        if !sender.queue.entries.isEmpty && model.desk.outgoing.contains(where: \.sending) { return false }
        return model.pullRequestFace != nil
    }

    var status: SessionStatusPill? {
        guard let row = model.row else { return nil }
        if let work = model.work.pull, let stage = work.stage {
            let pull = work.missed ? nil : work.pull
            let lines = SessionPillLines(added: pull?.additions, removed: pull?.deletions)
            // Only the verified comparison after the merged head can describe later edits.
            let afterMerge = work.newWork ? SessionPillLines(work.submission?.changes) : .none
            return SessionStatusPill(stage, number: work.number, base: model.base(of: work, row), lines: lines, afterMerge: afterMerge)
        }
        guard let count = model.changedFiles, count > 0 else { return nil }
        return SessionStatusPill(files: count, lines: model.work.changes.pillLines)
    }

    var body: some View {
        if let status, let face = model.pullRequestFace {
            Button { model.showPullRequest() } label: {
                label(status, face, counts: fit == .full)
            }
            .buttonStyle(SessionPillStyle())
            .accessibilityLabel(status.number.map { Text("\(face.words), number \(String($0))") } ?? Text(verbatim: face.words))
            .accessibilityValue(Text(verbatim: status.lines.spoken))
            .accessibilityHint("Shows workspace status")
            .accessibilityIdentifier("session-pull-request")
        }
    }

    private func label(_ status: SessionStatusPill, _ face: SessionPullRequestFace, counts: Bool) -> some View {
        HStack(spacing: 6) {
            if let number = status.number {
                Image(face.icon).font(.system(size: 15)).foregroundStyle(status.tone.color).accessibilityHidden(true)
                Text(verbatim: fit == .number || fit == .compact ? "#\(number)" : "#\(number) " + status.words)
            } else if fit == .compact, let count = model.changedFiles {
                Image("lucide-file-text").font(.system(size: 15)).accessibilityHidden(true)
                Text(verbatim: count.formatted())
            } else {
                Text(verbatim: status.words)
            }
            if counts {
                if let added = status.lines.added {
                    Text(verbatim: "+" + SessionPillLines.short(added)).foregroundStyle(ZerosColor.additionText)
                }
                if let removed = status.lines.removed {
                    Text(verbatim: "−" + SessionPillLines.short(removed)).foregroundStyle(ZerosColor.deletionText)
                }
            }
        }
        .foregroundStyle(status.tone == .quiet ? ZerosColor.ink : status.tone.color)
    }
}
