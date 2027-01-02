import Foundation
import ZerosCore

/// One box of an opened step: what it ran, what came back, what it changed.
nonisolated struct SessionStepBox: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        /// As typed, for the mono type.
        case command(String)
        /// What came back, for the mono type. `leftOut`: how many lines aren't here, at the start for a command, whose end
        /// always shows, and at the end for everything else.
        case output(String, leftOut: Int)
        /// `more`: how many changed lines aren't here.
        case change([ToolDiff.Line], more: Int)
        /// What the step was asked with, one "name: value" a line, or an address.
        case input(String)
        /// As `output`, in red.
        case error(String, leftOut: Int)
        /// A thought, a message, or what a helper was asked or told.
        case words([SessionBlock])
        case pictures([SessionPicture])
    }

    /// Its place in the step, from 0: the same while output grows.
    let id: Int
    /// "Command", "Output", "Change", "Input", "Error", a file's name, or nothing.
    let title: String?
    let content: Content
    /// All of it, also what isn't shown.
    let copyText: String
}

/// Works out a step's boxes. Call it when the step is opened, away from `body`: a row can hold a whole file. An empty list
/// means that there is nothing to open.
nonisolated enum SessionStepBoxes {
    static func make(_ step: SessionStep) -> [SessionStepBox] {
        var boxes = Boxes(step: step)
        let row = step.row
        switch step.kind {
        case .thought, .said:
            boxes.words(nil, row.fields["text"]?.text)
        case .command:
            boxes.command(SessionCommand.typed(row))
            boxes.output()
        case .read:
            // Codex reads with a command, and several files at once with one.
            if SessionStepFiles.reads(row).count > 1 { boxes.command(SessionCommand.typed(row)) }
            boxes.file(row.input.path.map(SessionStepWords.name))
        case .picture:
            boxes.pictures(SessionPictures.all(row))
        case .edited, .deleted, .moved:
            boxes.changes(SessionDiff(row))
        case .searched, .listed:
            boxes.output(or: String(localized: "Nothing found"))
        case .web, .opened:
            let action = row.input["action"]?.objectValue ?? [:]
            boxes.input(row.input.words("url", "URL", "query", "q") ?? action.words("url", "query"))
            boxes.output()
        case .connector where SessionShown.name(row) != nil: break
        case .connector:
            boxes.input(SessionConnector.arguments(row).map(SessionStepOutput.lines))
            boxes.output()
        case .helper:
            boxes.words(String(localized: "Input"), row.input.words("prompt", "task", "message", "content", "description"))
            boxes.words(String(localized: "Output"), row.isHelper ? SessionHelperReader.report(row) : SessionStepOutput.text(row))
        case .tasks:
            boxes.tasks(SessionTodoList(row))
        case .skill:
            boxes.input(row.input.words("args", "arguments"))
            boxes.output()
        case .pullRequest, .waited:
            boxes.output()
        case .other:
            boxes.input(row.fields["rawInput"].map(SessionStepOutput.lines))
            boxes.output()
        }
        boxes.failure()
        return boxes.all
    }

    private struct Boxes {
        let step: SessionStep
        var all: [SessionStepBox] = []

        private var row: SessionRow { step.row }
        private var failed: Bool { step.state == .failed }

        init(step: SessionStep) { self.step = step }

        private mutating func add(_ title: String?, _ content: SessionStepBox.Content, copy: String) {
            all.append(SessionStepBox(id: all.count, title: title, content: content, copyText: copy))
        }

        mutating func command(_ text: String?) {
            guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
            add(String(localized: "Command"), .command(text), copy: text)
        }

        mutating func input(_ text: String?) {
            guard let text, !text.isEmpty else { return }
            add(String(localized: "Input"), .input(text), copy: text)
        }

        mutating func words(_ title: String?, _ text: String?) {
            guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
            add(title, .words(SessionBlock.parse(text)), copy: text)
        }

        /// What came back, unless the step failed: then the error says it. `empty`: what to say when nothing did.
        mutating func output(or empty: String? = nil) {
            guard !failed else { return }
            let whole = SessionStepOutput.text(row).trimmingCharacters(in: .newlines)
            let text = whole.isEmpty ? (step.state == .running || row.availability != .available ? nil : empty) : whole
            guard let text else { return }
            let bounded = SessionStepOutput.bounded(text, keepsEnd: step.kind == .command)
            add(String(localized: "Output"), .output(bounded.text, leftOut: bounded.leftOut), copy: text)
        }

        /// A file's text under its name. Claude numbers the lines and puts notes for itself after them.
        mutating func file(_ name: String?) {
            guard !failed else { return }
            var text = SessionStepOutput.text(row)
            if text.prefixMatch(of: #/[ \t]*\d+(?:→|\t)/#) != nil {
                if let notes = text.range(of: "\n<system-reminder>") { text = String(text[..<notes.lowerBound]) }
                text = text.split(separator: "\n", omittingEmptySubsequences: false)
                    .map { line in line.prefixMatch(of: #/[ \t]*\d+(?:→|\t)/#).map { line[$0.range.upperBound...] } ?? line }
                    .joined(separator: "\n")
            }
            guard !text.isEmpty else { return }
            let bounded = SessionStepOutput.bounded(text, keepsEnd: false)
            add(name ?? String(localized: "Output"), .output(bounded.text, leftOut: bounded.leftOut), copy: text)
        }

        mutating func pictures(_ pictures: [SessionPicture]) {
            guard !failed, !pictures.isEmpty else { return }
            add(nil, .pictures(pictures), copy: pictures.map(\.name).joined(separator: "\n"))
        }

        /// One box a file; with several, each carries its file's name.
        mutating func changes(_ diff: SessionDiff?) {
            let files = diff?.files.filter { !$0.lines.isEmpty } ?? []
            for file in files {
                let shown = file.shown
                let title = files.count == 1 ? nil : file.path.map(SessionStepWords.name)
                add(title ?? String(localized: "Change"), .change(shown.lines, more: shown.more), copy: file.copyText)
            }
            if files.isEmpty { output() }
        }

        /// The whole list, each with its box. A step that changed one task has only that.
        mutating func tasks(_ list: SessionTodoList?) {
            guard let list, !list.items.isEmpty else {
                input(row.input.words("subject", "description"))
                return
            }
            let items = list.items.map {
                SessionBlock.Item(marker: "", checked: $0.done, depth: 0, blocks: [.text(AttributedString($0.text))])
            }
            add(nil, .words([.list(items)]), copy: list.items.map { ($0.done ? "[x] " : "[ ] ") + $0.text }.joined(separator: "\n"))
        }

        /// In the place of the output, with the exit code as its last line when the text doesn't tell it.
        mutating func failure() {
            guard failed else { return }
            var text = SessionStepOutput.error(row).trimmingCharacters(in: .newlines)
            if step.kind == .command, let code = SessionStepOutput.exitCode(row), code != 0 {
                let line = "exit \(code)"
                let told = text.range(of: #"(?i)\bexit(?:ed)?(?: with)?(?: (?:code|status))?:? \#(code)\b"#, options: .regularExpression)
                if told == nil { text = text.isEmpty ? line : text + "\n" + line }
            }
            if text.isEmpty {
                guard row.availability != .missingContent else { return }
                text = String(localized: "It failed and gave no reason")
            }
            let bounded = SessionStepOutput.bounded(text, keepsEnd: step.kind == .command)
            add(String(localized: "Error"), .error(bounded.text, leftOut: bounded.leftOut), copy: text)
        }
    }
}
