import Foundation
import ZerosCore

/// What an edit changed, from every shape the three agents store: Claude's and Cursor's patches with the file's own line
/// numbers, Codex's list of changes, and the old and new text where there is nothing better.
nonisolated struct SessionDiff: Equatable, Sendable {
    struct File: Equatable, Sendable {
        var path: String?
        var movedFrom: String?
        /// The file came or went with this step.
        var change: Change = .edited
        var lines: [ToolDiff.Line]
        var added: Int
        var removed: Int

        init(path: String?, lines: [ToolDiff.Line], change: Change = .edited, movedFrom: String? = nil) {
            self.path = path
            self.lines = lines
            self.change = change
            self.movedFrom = movedFrom
            added = lines.count { $0.change == .added }
            removed = lines.count { $0.change == .removed }
        }
    }

    enum Change: Equatable, Sendable { case edited, created, deleted, moved }

    var files: [File]

    /// Over all files. Cursor counts its lines itself, for a file it doesn't show.
    var added: Int { files.reduce(0) { $0 + $1.added } }
    var removed: Int { files.reduce(0) { $0 + $1.removed } }

    /// Nil when the row holds no change, such as an edit that is still being written.
    init?(_ row: SessionRow) {
        let files = Self.files(row)
        guard !files.isEmpty else { return nil }
        self.files = files
    }

    /// Real line numbers first, then what the step was asked to do.
    private static func files(_ row: SessionRow) -> [File] {
        let input = row.input, path = input.path
        if let hunks = row.output["structuredPatch"]?.arrayValue, let lines = lines(hunks: hunks), !lines.isEmpty {
            return [File(path: path, lines: lines)]
        }
        if let patch = [row.outputValue, row.output].lazy.compactMap({ $0.flatMap(patch) }).first {
            return [File(path: path ?? self.path(inPatch: patch), lines: lines(patch: patch))]
        }
        let changes = (input["changes"]?.arrayValue ?? []).compactMap(\.objectValue).compactMap(file)
        if !changes.isEmpty { return changes }
        let blocks = (row.fields["content"]?.arrayValue ?? []).compactMap(\.objectValue).filter { $0["type"]?.text == "diff" }
        let written = blocks.compactMap { block -> File? in
            if row.availability == .missingOriginal && block["oldText"] == nil { return nil }
            return block["newText"]?.text.map { new in
                File(path: block["path"]?.text ?? path, lines: ToolDiff.compare(old: block["oldText"]?.text ?? "", new: new))
            }
        }
        if !written.isEmpty { return written }
        let lines = lines(asked: input)
        return lines.isEmpty ? counted(row, path: path) : [File(path: path, lines: lines)]
    }

    // MARK: One provider's shape each

    /// Codex: `{path, kind: {type, move_path}, diff}`, where `diff` is a new file's text, a deleted file's text, or a patch.
    private static func file(_ change: [String: CloudJSONValue]) -> File? {
        guard let path = change["path"]?.text else { return nil }
        let kind = change["kind"]?.objectValue, type = kind?["type"]?.text ?? change["kind"]?.text ?? change["type"]?.text
        let target = (kind?["move_path"] ?? change["move_path"])?.text
        let body = change["diff"]?.text ?? change["unified_diff"]?.text ?? change["content"]?.text ?? ""
        switch type {
        case "add": return File(path: path, lines: ToolDiff.compare(old: "", new: body), change: .created)
        case "delete": return File(path: path, lines: removed(body), change: .deleted)
        default:
            let lines = isPatch(body) ? lines(patch: body) : ToolDiff.compare(old: "", new: body)
            return File(path: target ?? path, lines: lines, change: target == nil ? .edited : .moved,
                        movedFrom: target == nil ? nil : path)
        }
    }

    private static func removed(_ text: String) -> [ToolDiff.Line] {
        ToolDiff.compare(old: "", new: text).map { ToolDiff.Line(change: .removed, number: $0.number, text: $0.text) }
    }

    /// What the step was asked with: one or several replacements, a patch, or a whole file.
    private static func lines(asked input: [String: CloudJSONValue]) -> [ToolDiff.Line] {
        if let new = (input["new_string"] ?? input["newString"])?.text {
            return ToolDiff.compare(old: (input["old_string"] ?? input["oldString"])?.text ?? "", new: new)
        }
        var lines: [ToolDiff.Line] = []
        for edit in (input["edits"]?.arrayValue ?? []).compactMap(\.objectValue) {
            guard let new = (edit["new_string"] ?? edit["newString"])?.text else { continue }
            if !lines.isEmpty { lines.append(gap) }
            lines += ToolDiff.compare(old: (edit["old_string"] ?? edit["oldString"])?.text ?? "", new: new)
        }
        if !lines.isEmpty { return lines }
        if let patch = patch(input) { return self.lines(patch: patch) }
        for key in ["content", "contents", "fileText", "text"] {
            if let whole = input[key]?.text { return ToolDiff.compare(old: "", new: whole) }
        }
        return []
    }

    /// Cursor says how many lines an edit changed also where it shows none.
    private static func counted(_ row: SessionRow, path: String?) -> [File] {
        guard let value = row.outputValue else { return [] }
        let added = (value["linesAdded"] ?? value["linesCreated"])?.integer, removed = value["linesRemoved"]?.integer
        guard added != nil || removed != nil else { return [] }
        var file = File(path: path, lines: [])
        file.added = added ?? 0
        file.removed = removed ?? 0
        return [file]
    }

    // MARK: Patches

    static let gap = ToolDiff.Line(change: .gap, number: nil, text: "")

    /// Claude's hunks, `{oldStart, newStart, lines}`.
    private static func lines(hunks: [CloudJSONValue]) -> [ToolDiff.Line]? {
        var lines: [ToolDiff.Line] = []
        for hunk in hunks {
            guard let fields = hunk.objectValue, let old = fields["oldStart"]?.integer, let new = fields["newStart"]?.integer,
                  let body = fields["lines"]?.arrayValue else { return nil }
            if !lines.isEmpty { lines.append(gap) }
            var place: (old: Int?, new: Int?) = (old, new)
            lines += body.compactMap(\.text).compactMap { line(Substring($0), &place) }
        }
        return lines
    }

    private static func patch(_ fields: [String: CloudJSONValue]) -> String? {
        ["diffString", "unified_diff", "patch", "diff"].lazy.compactMap { fields[$0]?.text }.first(where: isPatch)
    }

    static func isPatch(_ text: String) -> Bool { text.hasPrefix("@@") || text.contains("\n@@") }

    /// The file a patch names in its head.
    private static func path(inPatch patch: String) -> String? {
        for line in patch.split(separator: "\n", maxSplits: 12) where line.hasPrefix("+++ ") {
            let name = line.dropFirst(4).prefix { $0 != "\t" }.trimmingCharacters(in: .whitespaces)
            return name == "/dev/null" ? nil : name.hasPrefix("b/") ? String(name.dropFirst(2)) : name
        }
        return nil
    }

    /// The lines of a unified patch with their numbers. A hunk that doesn't say where it stands has none.
    static func lines(patch: String) -> [ToolDiff.Line] {
        var lines: [ToolDiff.Line] = []
        var place: (old: Int?, new: Int?) = (nil, nil)
        var inHunk = false
        var rows = patch.replacing("\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false)
        if rows.last?.isEmpty == true { rows.removeLast() }
        for (index, row) in rows.enumerated() {
            if row.hasPrefix("@@") {
                if !lines.isEmpty { lines.append(gap) }
                let numbers = row.firstMatch(of: #/^@@+ -(\d+)(?:,\d+)? \+(\d+)/#)
                place = (numbers.flatMap { Int($0.1) }, numbers.flatMap { Int($0.2) })
                inHunk = true
            } else if row.hasPrefix("diff --git ") || startsFile(rows, index) {
                inHunk = false
            } else if inHunk, let line = line(row, &place) {
                lines.append(line)
            }
        }
        return lines
    }

    /// The head of the next file, `--- a/x` and then `+++ b/x`, isn't a change.
    private static func startsFile(_ rows: [Substring], _ index: Int) -> Bool {
        rows[index].hasPrefix("--- ") && rows.indices.contains(index + 1) && rows[index + 1].hasPrefix("+++ ")
    }

    /// One line led by " ", "-" or "+". Nil for "\ No newline at end of file", which says nothing a reader needs.
    private static func line(_ row: Substring, _ place: inout (old: Int?, new: Int?)) -> ToolDiff.Line? {
        let text = String(row.dropFirst())
        switch row.first {
        case "\\": return nil
        case "-":
            defer { place.old = place.old.map { $0 + 1 } }
            return ToolDiff.Line(change: .removed, number: place.old, text: text)
        case "+":
            defer { place.new = place.new.map { $0 + 1 } }
            return ToolDiff.Line(change: .added, number: place.new, text: text)
        default:
            defer { place = (place.old.map { $0 + 1 }, place.new.map { $0 + 1 }) }
            return ToolDiff.Line(change: .context, number: place.new, text: text)
        }
    }
}

nonisolated extension SessionDiff.File {
    /// The lines as they are drawn: a bounded number, none longer than the box needs.
    var shown: (lines: [ToolDiff.Line], more: Int) {
        let kept = lines.prefix(ToolDiff.limit).map { line in
            line.text.count <= ToolDiff.lineLimit ? line
                : ToolDiff.Line(change: line.change, number: line.number, text: line.text.prefix(ToolDiff.lineLimit) + "…")
        }
        return (Array(kept), lines.dropFirst(ToolDiff.limit).count { $0.change == .added || $0.change == .removed })
    }

    /// The change as text, with a sign before each line.
    var copyText: String {
        lines.map { line in
            switch line.change {
            case .context: " " + line.text
            case .added: "+" + line.text
            case .removed: "-" + line.text
            case .gap: "…"
            }
        }.joined(separator: "\n")
    }
}
