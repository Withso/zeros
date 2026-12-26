import Foundation
import ZerosCore

/// The files an edit would change, as the approval sends them. Pure: what each line of the card says comes from here.
nonisolated struct SessionChangePreview: Equatable, Sendable {
    /// Where a file's lines come from, by provider.
    enum Source: Equatable, Sendable {
        /// Claude sends the words before and after, once per place.
        case texts([Texts])
        /// Codex and Cursor send a patch.
        case patch(String)
        case unknown
    }

    struct Texts: Equatable, Sendable {
        let old: String
        let new: String
    }

    struct File: Equatable, Sendable, Identifiable {
        let id: Int
        /// The path as the card shows it.
        let path: String
        /// The file's name alone, where that says enough: not for a file outside the workspace, one of two with the same
        /// name, or one that moves.
        var label: String
        let source: Source
    }

    let files: [File]

    /// Nil when the approval names no file. `row` is the call's row in the history: Codex puts the lines only there.
    init?(_ approval: LiveApproval, workspace: String?, row: [String: CloudJSONValue]?) {
        let input = approval.call.input
        let changes = row?["rawInput"]?.objectValue?["changes"]?.arrayValue ?? []
        var files = changes.compactMap(\.objectValue).enumerated().compactMap { index, change in
            Self.file(index, change: change, workspace: workspace)
        }
        if files.isEmpty {
            let paths = Self.paths(input)
            files = paths.enumerated().map { index, path in
                Self.file(index, path: path, source: paths.count == 1 ? Self.source(input) : .unknown, workspace: workspace)
            }
        }
        guard !files.isEmpty else { return nil }
        let names = Dictionary(grouping: files, by: \.label).mapValues(\.count)
        for index in files.indices where names[files[index].label, default: 0] > 1 { files[index].label = files[index].path }
        self.files = files
    }

    /// The files a call names: one tool's own file, else the list of a patch.
    static func paths(_ input: [String: CloudJSONValue]) -> [String] {
        let one = ["file_path", "notebook_path", "path"].lazy.compactMap { input[$0]?.text }.first { !$0.isEmpty }
        return one.map { [$0] } ?? (input["filePaths"]?.arrayValue ?? []).compactMap(\.text).filter { !$0.isEmpty }
    }

    private static func file(_ index: Int, path: String, source: Source, workspace: String?) -> File {
        let short = SessionPath.short(path, workspace: workspace)
        let outside = short.hasPrefix("/") || short.hasPrefix("~")
        return File(id: index, path: short, label: outside ? short : ToolFace.basename(short), source: source)
    }

    /// One of Codex's changes: a new or deleted file comes as its whole text, a changed one as a patch.
    private static func file(_ index: Int, change: [String: CloudJSONValue], workspace: String?) -> File? {
        guard let path = change["path"]?.text, !path.isEmpty else { return nil }
        let kind = change["kind"]?.objectValue
        let diff = change["diff"]?.text ?? ""
        let source: Source = switch kind?["type"]?.text {
        case "add": .texts([Texts(old: "", new: diff)])
        case "delete": .texts([Texts(old: diff, new: "")])
        default: .patch(diff)
        }
        guard let target = kind?["move_path"]?.text, !target.isEmpty else {
            return file(index, path: path, source: source, workspace: workspace)
        }
        let moved = SessionPath.short(path, workspace: workspace) + " → " + SessionPath.short(target, workspace: workspace)
        return File(id: index, path: moved, label: moved, source: source)
    }

    private static func source(_ input: [String: CloudJSONValue]) -> Source {
        if let diff = input["diff"]?.text { return .patch(diff) }
        if let new = input["new_string"]?.text { return .texts([Texts(old: input["old_string"]?.text ?? "", new: new)]) }
        if let edits = input["edits"]?.arrayValue {
            return .texts(edits.compactMap(\.objectValue).compactMap { edit in
                edit["new_string"]?.text.map { Texts(old: edit["old_string"]?.text ?? "", new: $0) }
            })
        }
        // A file written whole, or a notebook's cell.
        if let new = input["content"]?.text ?? input["new_source"]?.text { return .texts([Texts(old: "", new: new)]) }
        return .unknown
    }
}

/// A file's lines as its box shows them, and how many come and go in all.
nonisolated struct SessionFileLines: Equatable, Sendable {
    static let limit = 60

    let lines: [ToolDiff.Line]
    /// Lines past the limit.
    let more: Int
    let added: Int
    let removed: Int

    /// Nil when the provider sent no lines.
    init?(_ source: SessionChangePreview.Source) {
        var all: [ToolDiff.Line] = []
        switch source {
        case .unknown: return nil
        case .patch(let patch): all = Self.lines(of: patch)
        case .texts(let texts):
            for (index, text) in texts.enumerated() {
                if index > 0 { all.append(ToolDiff.Line(change: .gap, number: nil, text: "")) }
                all += ToolDiff.compare(old: text.old, new: text.new)
            }
        }
        guard !all.isEmpty else { return nil }
        added = all.count { $0.change == .added }
        removed = all.count { $0.change == .removed }
        more = max(0, all.count - Self.limit)
        lines = all.prefix(Self.limit).map { line in
            guard line.text.count > ToolDiff.lineLimit else { return line }
            return ToolDiff.Line(change: line.change, number: line.number, text: line.text.prefix(ToolDiff.lineLimit) + "…")
        }
    }

    /// A patch's lines with the file's own numbers. A patch without "@@" lines, as Cursor sends for a new file, has none.
    static func lines(of patch: String) -> [ToolDiff.Line] {
        let rows = patch.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        let numbered = rows.contains { $0.hasPrefix("@@ ") }
        var lines: [ToolDiff.Line] = []
        // The next line's number in each file, and how many lines of the part are still to come: what follows a whole
        // part, such as Codex's "Moved to", is no line of the file.
        var old = 0, new = 0, oldLeft = 0, newLeft = 0
        for row in rows {
            if row.hasPrefix("@@ "), let part = row.firstMatch(of: #/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/#) {
                if !lines.isEmpty { lines.append(ToolDiff.Line(change: .gap, number: nil, text: "")) }
                old = Int(part.1) ?? 0
                new = Int(part.3) ?? 0
                oldLeft = part.2.flatMap { Int($0) } ?? 1
                newLeft = part.4.flatMap { Int($0) } ?? 1
                continue
            }
            if numbered, oldLeft <= 0, newLeft <= 0 { continue }
            if !numbered, row.isEmpty || ["--- ", "+++ ", "diff --git ", "index "].contains(where: row.hasPrefix) { continue }
            let text = String(row.dropFirst())
            switch row.first {
            case "-":
                lines.append(ToolDiff.Line(change: .removed, number: numbered ? old : nil, text: text))
                old += 1
                oldLeft -= 1
            case "+":
                lines.append(ToolDiff.Line(change: .added, number: numbered ? new : nil, text: text))
                new += 1
                newLeft -= 1
            // "\ No newline at end of file" says nothing a reader needs.
            case "\\": continue
            default:
                let words = row.first == " " ? text : String(row)
                lines.append(ToolDiff.Line(change: .context, number: numbered ? new : nil, text: words))
                old += 1
                new += 1
                oldLeft -= 1
                newLeft -= 1
            }
        }
        return lines
    }
}
