import Foundation
import ZerosCore

/// Reads a stored row into a step of the agent. What a step is called depends only on its own row, so a page that is made
/// again takes most of them from the time before.
nonisolated enum SessionStepReader {
    /// Nil for a row that isn't a step. `running` is only true for a row the agent works on now.
    static func step(_ row: SessionRow) -> SessionStep? {
        let name: SessionStepName
        if row.isThought {
            let time = row.fields["durationMs"]?.milliseconds
            name = SessionStepName(.thought, SessionStepWords.thought(time), SessionStepWords.thinking)
        } else if row.isAgentText {
            let words = SessionStepWords.firstLine(row.words) ?? SessionStepWords.short(row.words)
            name = SessionStepName(.said, words)
        } else if row.kind == "tool" {
            name = SessionToolReader.name(row)
        } else {
            return nil
        }
        var step = SessionStep(row: row, kind: name.kind, title: name.title, doing: name.doing,
                               state: row.hasFailed ? .failed : .done)
        step.note = name.note
        step.startedAt = row.fields["createdAt"]?.milliseconds ?? row.createdAt
        step.endedAt = row.kind == "tool" ? (row.isOpen ? nil : row.settledAt) : row.fields["updatedAt"]?.milliseconds
        // What a failed edit wanted to change isn't in the file.
        if [.edited, .deleted, .moved].contains(step.kind), !row.hasFailed, let diff = SessionDiff(row) {
            step.added = diff.added
            step.removed = diff.removed
        }
        return step
    }
}

nonisolated extension SessionStep {
    func with(title: String? = nil, state: SessionState? = nil) -> SessionStep {
        var copy = SessionStep(row: row, kind: kind, title: title ?? self.title, doing: doing, state: state ?? self.state)
        copy.added = added
        copy.removed = removed
        copy.note = note
        copy.startedAt = startedAt
        copy.endedAt = state == .running ? nil : endedAt
        return copy
    }
}

/// The names of the tools' steps, as in the list of every kind of step.
nonisolated enum SessionToolReader {
    private typealias Words = SessionStepWords

    static func name(_ row: SessionRow) -> SessionStepName {
        if row.isHelper { return helper(row) }
        if let pullRequest = SessionPullRequestReader.name(row) { return pullRequest }
        if SessionPictures.isMaking(row) { return madePicture(row) }
        switch row.toolKind {
        case "read": return read(row)
        case "edit", "delete", "move": return edited(row)
        case "execute": return command(row)
        case "search": return searched(row)
        case "list": return listed(row)
        case "web_search", "fetch": return web(row)
        case "mcp": return connector(row)
        case "skill": return skill(row)
        case "task_create", "task_update": return SessionStepName(.tasks, tasksDone, tasksDoing)
        case "tool_search": return SessionStepName(.other, String(localized: "Looked for tools"), String(localized: "Looking for tools"))
        case "background_task": return background(row)
        default: return other(row)
        }
    }

    // MARK: Files

    private static func read(_ row: SessionRow) -> SessionStepName {
        guard let path = row.input.path else {
            let isPicture = row.title == "Read image"
            return isPicture ? SessionStepName(.picture, String(localized: "Looked at a picture"), String(localized: "Looking at a picture"))
                : SessionStepName(.read, String(localized: "Read a file"), String(localized: "Reading a file"))
        }
        let name = Words.name(path)
        return ToolFace.isImage(path)
            ? SessionStepName(.picture, String(localized: "Looked at \(name)"), String(localized: "Looking at \(name)"))
            : SessionStepName(.read, String(localized: "Read \(name)"), String(localized: "Reading \(name)"))
    }

    private static func madePicture(_ row: SessionRow) -> SessionStepName {
        guard let name = SessionPictures.path(row).map(Words.name) else {
            return SessionStepName(.picture, String(localized: "Made a picture"), String(localized: "Making a picture"))
        }
        return SessionStepName(.picture, String(localized: "Made \(name)"), String(localized: "Making \(name)"))
    }

    /// One file by its name, several by their number.
    private static func edited(_ row: SessionRow) -> SessionStepName {
        let changes = (row.input["changes"]?.arrayValue ?? []).compactMap(\.objectValue)
        let kinds = changes.map { $0["kind"]?.objectValue?["type"]?.text ?? $0["kind"]?.text ?? $0["type"]?.text }
        let moves = changes.count { ($0["kind"]?.objectValue?["move_path"] ?? $0["move_path"])?.text != nil }
        let kind: SessionStep.Kind = switch row.toolKind {
        case "delete": .deleted
        case "move": .moved
        default:
            if changes.isEmpty { .edited } else if kinds.allSatisfy({ $0 == "delete" }) { .deleted }
            else if moves == changes.count { .moved } else { .edited }
        }
        let paths = SessionStepFiles.paths(row)
        let subject = switch paths.count {
        case 0: String(localized: "a file")
        case 1: Words.name(paths[0])
        default: String(localized: "\(paths.count) files")
        }
        switch kind {
        case .deleted: return SessionStepName(kind, String(localized: "Deleted \(subject)"), String(localized: "Deleting \(subject)"))
        case .moved: return SessionStepName(kind, String(localized: "Moved \(subject)"), String(localized: "Moving \(subject)"))
        default: return SessionStepName(kind, String(localized: "Edited \(subject)"), String(localized: "Editing \(subject)"))
        }
    }

    // MARK: Commands and searches

    private static func command(_ row: SessionRow) -> SessionStepName {
        // Codex tells which files a command only reads.
        let reads = SessionStepFiles.reads(row)
        if let first = reads.first {
            let subject = reads.count == 1 ? Words.name(first) : String(localized: "\(reads.count) files")
            return SessionStepName(.read, String(localized: "Read \(subject)"), String(localized: "Reading \(subject)"))
        }
        if let order = row.input.words("description") { return SessionStepName(.command, order: Words.short(order)) }
        guard let typed = SessionCommand.typed(row).map({ Words.short($0) }) else {
            return SessionStepName(.command, String(localized: "Ran a command"), String(localized: "Running a command"))
        }
        return SessionStepName(.command, String(localized: "Ran \(typed)"), String(localized: "Running \(typed)"))
    }

    private static func searched(_ row: SessionRow) -> SessionStepName {
        guard let pattern = row.input.words("globPattern", "pattern", "query", "regex", "glob", "searchTerm").map({ Words.short($0, 80) }) else {
            return SessionStepName(.searched, String(localized: "Searched the files"), String(localized: "Searching the files"))
        }
        return SessionStepName(.searched, String(localized: "Searched for “\(pattern)”"), String(localized: "Searching “\(pattern)”"))
    }

    private static func listed(_ row: SessionRow) -> SessionStepName {
        guard let path = row.input.words("path", "dir", "directory", "file_path").map(Words.folder), path != ".", !path.isEmpty else {
            return SessionStepName(.listed, String(localized: "Listed the files"), String(localized: "Listing the files"))
        }
        return SessionStepName(.listed, String(localized: "Listed \(path)"), String(localized: "Listing \(path)"))
    }

    private static func web(_ row: SessionRow) -> SessionStepName {
        let action = row.input["action"]?.objectValue ?? [:]
        guard let address = row.input.words("url", "URL") ?? action.words("url") else {
            return row.toolKind == "fetch"
                ? SessionStepName(.opened, String(localized: "Opened a page"), String(localized: "Opening a page"))
                : SessionStepName(.web, String(localized: "Searched the web"), String(localized: "Searching the web"))
        }
        let host = Words.host(address)
        return SessionStepName(.opened, String(localized: "Opened \(host)"), String(localized: "Opening \(host)"))
    }

    // MARK: Tools

    private static func connector(_ row: SessionRow) -> SessionStepName {
        if let shown = SessionShown.name(row) { return shown }
        guard let (server, tool) = SessionConnector.identity(row) else { return other(row, kind: .connector) }
        return SessionStepName(.connector, "\(server): \(tool)")
    }

    private static func skill(_ row: SessionRow) -> SessionStepName {
        guard let name = row.input.words("skill", "command", "name").map({ $0.hasPrefix("/") ? String($0.dropFirst()) : $0 }) else {
            return SessionStepName(.skill, String(localized: "Used a skill"), String(localized: "Using a skill"))
        }
        return SessionStepName(.skill, String(localized: "Used the skill \(name)"), String(localized: "Using the skill \(name)"))
    }

    private static let tasksDone = String(localized: "Updated the task list")
    private static let tasksDoing = String(localized: "Updating the task list")

    private static func helper(_ row: SessionRow) -> SessionStepName {
        SessionStepName(.helper, String(localized: "Helper: \(SessionHelperReader.name(row))"))
    }

    /// The record of something that went on in the background, where nothing else in the chat tells of it.
    private static func background(_ row: SessionRow) -> SessionStepName {
        let name = Words.short(row.input.words("name", "description", "command") ?? String(localized: "Background task"))
        if row.input["taskType"]?.text == "local_agent" { return SessionStepName(.helper, String(localized: "Helper: \(name)")) }
        return SessionStepName(.command, String(localized: "Ran \(name)"), String(localized: "Running \(name)"))
    }

    private static func waited(_ count: Int, helpers: Bool) -> SessionStepName {
        if helpers {
            return SessionStepName(.waited, count == 1 ? String(localized: "Waited for 1 helper") : String(localized: "Waited for \(count) helpers"),
                                   Words.waiting(helpers: count))
        }
        return SessionStepName(.waited, count == 1 ? String(localized: "Waited for 1 background task") : String(localized: "Waited for \(count) background tasks"),
                               count == 1 ? String(localized: "Waiting for 1 background task") : String(localized: "Waiting for \(count) background tasks"))
    }

    // MARK: Everything else

    private static func other(_ row: SessionRow, kind: SessionStep.Kind = .other) -> SessionStepName {
        let input = row.input
        if input["type"]?.text == "sleep" { return SessionStepName(.waited, String(localized: "Waited"), String(localized: "Waiting")) }
        if let list = SessionTodoList(row) { return SessionStepName(.tasks, tasksDone, tasksDoing, note: list.note) }
        if input["notebook_path"] != nil { return edited(row) }
        let named = input["tool"]?.text ?? row.title
        switch named {
        case "wait": return waited(max(1, input["receiverThreadIds"]?.arrayValue?.count ?? 1), helpers: true)
        case "sendMessage", "sendInput", "followupTask", "SendMessage":
            let to = input.words("recipient", "to").map { String(localized: "Message to \($0)") }
            return SessionStepName(.helper, to ?? String(localized: "Message to a helper"))
        case "TaskOutput", "BashOutput", "AgentOutputTool", "Monitor":
            return waited(max(1, input["task_ids"]?.arrayValue?.count ?? 1), helpers: false)
        case "TaskStop", "KillShell", "KillBash":
            return SessionStepName(kind, String(localized: "Stopped a background task"), String(localized: "Stopping a background task"))
        case "TaskList", "TaskGet":
            return SessionStepName(.tasks, String(localized: "Looked at the task list"), String(localized: "Looking at the task list"))
        case "TodoWrite", "Updating plan", "Updating todos": return SessionStepName(.tasks, tasksDone, tasksDoing)
        default: break
        }
        let title = Words.short(row.title)
        if title.isEmpty { return SessionStepName(kind, String(localized: "Used a tool"), String(localized: "Using a tool")) }
        if SessionVerbs.tell(title) != nil { return SessionStepName(kind, order: title) }
        return SessionStepName(kind, String(localized: "Used \(title)"), String(localized: "Using \(title)"))
    }
}
