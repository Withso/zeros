import Foundation

/// The grey line of a group: "Explored 3 files, edited 2 files, ran 1 command (1 failed)". A file counts once, however often
/// the agent came back to it.
nonisolated enum SessionWorkTitle {
    static func make(_ steps: [SessionStep]) -> String {
        var parts = [pictures(steps), explored(steps), edited(steps)]
        let commands = steps.count { $0.kind == .command }
        parts.append(commands == 0 ? nil : commands == 1 ? String(localized: "ran 1 command") : String(localized: "ran \(commands) commands"))
        parts += [web(steps), opened(steps), pullRequests(steps), tools(steps)]
        let told = parts.compactMap { $0 }
        let title = told.isEmpty ? quiet(steps) : capital(told.joined(separator: ", "))
        let failed = steps.count { $0.state == .failed }
        return failed == 0 ? title : String(localized: "\(title) (\(failed) failed)")
    }

    private static func capital(_ words: String) -> String { words.prefix(1).uppercased() + words.dropFirst() }

    private static func files(_ steps: [SessionStep]) -> Int {
        var paths: Set<String> = [], unnamed = 0
        for step in steps {
            let own = SessionStepFiles.paths(step.row)
            if own.isEmpty { unnamed += 1 } else { paths.formUnion(own) }
        }
        return paths.count + unnamed
    }

    private static func pictures(_ steps: [SessionStep]) -> String? {
        let made = steps.count { $0.kind == .picture && SessionPictures.isMaking($0.row) }
        let seen = files(steps.filter { $0.kind == .picture && !SessionPictures.isMaking($0.row) })
        let parts = [
            seen == 0 ? nil : seen == 1 ? String(localized: "looked at 1 picture") : String(localized: "looked at \(seen) pictures"),
            made == 0 ? nil : made == 1 ? String(localized: "made 1 picture") : String(localized: "made \(made) pictures"),
        ].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    /// Files it read; with searches and folders among them, all of it is exploring.
    private static func explored(_ steps: [SessionStep]) -> String? {
        let read = files(steps.filter { $0.kind == .read })
        let searched = steps.count { $0.kind == .searched }, listed = steps.count { $0.kind == .listed }
        switch (read, searched, listed) {
        case (0, 0, 0): return nil
        case (_, 0, 0): return read == 1 ? String(localized: "read 1 file") : String(localized: "read \(read) files")
        case (0, _, 0): return String(localized: "searched the files")
        case (0, 0, _): return listed == 1 ? String(localized: "listed 1 folder") : String(localized: "listed \(listed) folders")
        default: return String(localized: "explored \(read + searched + listed) files")
        }
    }

    private static func edited(_ steps: [SessionStep]) -> String? {
        let changed = steps.filter { [.edited, .deleted, .moved].contains($0.kind) }
        guard let first = changed.first else { return nil }
        let count = files(changed)
        switch first.kind {
        case .deleted where changed.allSatisfy({ $0.kind == .deleted }):
            return count == 1 ? String(localized: "deleted 1 file") : String(localized: "deleted \(count) files")
        case .moved where changed.allSatisfy({ $0.kind == .moved }):
            return count == 1 ? String(localized: "moved 1 file") : String(localized: "moved \(count) files")
        default:
            return count == 1 ? String(localized: "edited 1 file") : String(localized: "edited \(count) files")
        }
    }

    private static func web(_ steps: [SessionStep]) -> String? {
        steps.contains { $0.kind == .web } ? String(localized: "searched the web") : nil
    }

    private static func opened(_ steps: [SessionStep]) -> String? {
        let count = steps.count { $0.kind == .opened }
        return count == 0 ? nil : count == 1 ? String(localized: "opened 1 page") : String(localized: "opened \(count) pages")
    }

    private static func pullRequests(_ steps: [SessionStep]) -> String? {
        steps.contains { $0.kind == .pullRequest } ? String(localized: "opened a pull request") : nil
    }

    private static func tools(_ steps: [SessionStep]) -> String? {
        let count = steps.count { [.connector, .skill, .other].contains($0.kind) }
        return count == 0 ? nil : count == 1 ? String(localized: "used 1 tool") : String(localized: "used \(count) tools")
    }

    /// Steps that don't count beside others: its task list, waiting, its thoughts and its words.
    private static func quiet(_ steps: [SessionStep]) -> String {
        for kind in [SessionStep.Kind.tasks, .waited, .helper] {
            if let last = steps.last(where: { $0.kind == kind }) { return last.title }
        }
        let thoughts = steps.filter { $0.kind == .thought }
        if !thoughts.isEmpty { return SessionStepWords.thought(thoughts.reduce(0) { $0 + ($1.lasted ?? 0) }) }
        return steps.count == 1 ? String(localized: "Wrote 1 message") : String(localized: "Wrote \(steps.count) messages")
    }
}

nonisolated extension SessionStep {
    /// How long it took, in milliseconds.
    var lasted: Int? {
        if kind == .thought, let told = row.fields["durationMs"]?.milliseconds { return told }
        guard let startedAt, let endedAt, endedAt > startedAt else { return nil }
        return endedAt - startedAt
    }
}
