import Foundation
import ZerosCore

/// What a step gave back, as text. Every agent wraps it in another way: Claude as plain text or content blocks, Codex with
/// the exit code beside it, Cursor inside an envelope.
nonisolated enum SessionStepOutput {
    /// All of it, without a terminal's colours. Empty when there is nothing to read.
    static func text(_ row: SessionRow) -> String {
        let raw = row.fields["rawOutput"].flatMap { read($0) } ?? ""
        return plain(raw.isEmpty ? row.fields["content"]?.blockText ?? "" : raw)
    }

    static func exitCode(_ row: SessionRow) -> Int? { ToolFace.exitCode(row.fields["rawOutput"]) }

    /// Why a step failed: what it says about that, else what it gave back.
    static func error(_ row: SessionRow) -> String {
        let output = row.output, inner = output["error"]?.objectValue ?? row.outputValue ?? [:]
        let said = output.words("error", "message") ?? inner.words("message", "error")
        let text = said.map(plain) ?? text(row)
        // Claude puts its refusals in marks that are meant for the model.
        guard let match = text.wholeMatch(of: #/\s*<tool_use_error>([\s\S]*?)<\/tool_use_error>\s*/#) else { return text }
        return String(match.1).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: Shapes

    private static func read(_ value: CloudJSONValue, depth: Int = 0) -> String? {
        if let text = value.text { return text }
        if let blocks = value.arrayValue { return value.blockText ?? list(blocks) }
        guard let fields = value.objectValue, depth < 4 else { return value.integer.map(String.init) }
        if let printed = printed(fields) { return printed }
        for key in ["content", "text", "report", "results", "message", "error"] {
            guard let inner = fields[key], inner != .null else { continue }
            if let text = read(inner, depth: depth + 1), !text.isEmpty { return text }
        }
        for key in ["value", "success", "result", "file", "raw"] {
            guard let inner = fields[key], inner.objectValue != nil else { continue }
            if let text = read(inner, depth: depth + 1), !text.isEmpty { return text }
        }
        return found(fields) ?? values(fields)
    }

    /// A command's two streams, one after the other.
    private static func printed(_ fields: [String: CloudJSONValue]) -> String? {
        if let output = (fields["output"] ?? fields["aggregatedOutput"])?.text { return output }
        guard fields["stdout"] != nil || fields["stderr"] != nil else { return nil }
        return [fields["stdout"]?.text, fields["stderr"]?.text].compactMap { $0 }.filter { !$0.isEmpty }
            .joined(separator: "\n")
    }

    /// Cursor's matches: `workspaceResults: {folder: {type, output: {matches | files | counts}}}`, or a plain list of files.
    private static func found(_ fields: [String: CloudJSONValue]) -> String? {
        if let files = fields["files"]?.arrayValue { return files.compactMap(\.text).joined(separator: "\n") }
        guard let folders = fields["workspaceResults"]?.objectValue else { return nil }
        let lines = folders.keys.sorted().flatMap { folder -> [String] in
            let output = folders[folder]?.objectValue?["output"]?.objectValue ?? [:]
            let matches = (output["matches"]?.arrayValue ?? []).compactMap(\.objectValue).compactMap { match -> String? in
                guard let file = match["file"]?.text else { return nil }
                let place = match["lineNumber"]?.integer.map { "\(file):\($0)" } ?? file
                return match["line"]?.text.map { "\(place): \($0)" } ?? place
            }
            let counts = (output["counts"]?.arrayValue ?? []).compactMap(\.objectValue).compactMap { count in
                count["file"]?.text.map { "\($0): \(count["count"]?.integer ?? 0)" }
            }
            return matches + (output["files"]?.arrayValue ?? []).compactMap(\.text) + counts
        }
        return lines.joined(separator: "\n")
    }

    /// Hits of a search on the web: name and address of each.
    private static func list(_ items: [CloudJSONValue]) -> String? {
        let lines = items.compactMap(\.objectValue).compactMap { fields -> String? in
            let line = [fields.words("title", "name"), fields.words("url", "link")].compactMap { $0 }
            return line.isEmpty ? nil : line.joined(separator: "\n")
        }
        return lines.isEmpty ? nil : lines.joined(separator: "\n\n")
    }

    /// Fields that say how it went, for the app and not for a reader.
    private static let bookkeeping: Set<String> = [
        "status", "exitCode", "durationMs", "duration_ms", "type", "isError", "is_error", "structuredPatch", "_meta", "zerosTransport",
        "agentId", "zerosQuestion", "zerosPlanReview", "data", "blob", "savedPath",
    ]

    /// Anything else as lines of its values.
    private static func values(_ fields: [String: CloudJSONValue]) -> String? {
        let shown = fields.filter { !bookkeeping.contains($0.key) && !$0.key.hasPrefix("_zeros") }
        return shown.isEmpty ? nil : lines(.object(shown))
    }

    /// "name: value" for each value, in a fixed order: the names a reader looks for first, then by the alphabet.
    static func lines(_ value: CloudJSONValue) -> String {
        guard let fields = value.objectValue else { return value.text ?? json(value) }
        let first = ["id", "name", "title", "query", "path", "url"]
        let names = fields.keys.filter { !$0.hasPrefix("_zeros") && fields[$0] != .null }.sorted {
            let left = first.firstIndex(of: $0) ?? first.count, right = first.firstIndex(of: $1) ?? first.count
            return left == right ? $0 < $1 : left < right
        }
        return names.map { "\($0): \(fields[$0].map { $0.text ?? json($0) } ?? "")" }.joined(separator: "\n")
    }

    private static func json(_ value: CloudJSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    // MARK: A terminal's text

    /// Without colours and other orders to a terminal. A line that a program wrote over again, such as a progress bar,
    /// reads as it stood last.
    static func plain(_ text: String) -> String {
        guard text.utf8.contains(where: { $0 == 0x1b || $0 == 0x0d || $0 == 0x08 }) else { return text }
        var result: [UInt8] = []
        result.reserveCapacity(text.utf8.count)
        var lineStart = 0
        var bytes = text.utf8.makeIterator()
        var next = bytes.next()
        while let byte = next {
            next = bytes.next()
            switch byte {
            case 0x1b: skipOrder(&next, &bytes)
            case 0x0d:
                if next == 0x0a || next == nil || next == 0x0d { continue }
                result.removeSubrange(lineStart...)
            case 0x08: if result.count > lineStart { result.removeLast() }
            case 0x0a:
                result.append(byte)
                lineStart = result.count
            default: result.append(byte)
            }
        }
        return String(decoding: result, as: UTF8.self)
    }

    /// Goes past one order: `ESC [ … letter`, `ESC ] … BEL`, or a single letter.
    private static func skipOrder(_ next: inout UInt8?, _ bytes: inout String.UTF8View.Iterator) {
        switch next {
        case UInt8(ascii: "["):
            next = bytes.next()
            while let byte = next, !(0x40...0x7e).contains(byte) { next = bytes.next() }
            next = bytes.next()
        case UInt8(ascii: "]"):
            while let byte = next, byte != 0x07, byte != 0x1b { next = bytes.next() }
            if next == 0x1b { next = bytes.next() }
            next = bytes.next()
        case UInt8(ascii: "("), UInt8(ascii: ")"):
            _ = bytes.next()
            next = bytes.next()
        default: next = bytes.next()
        }
    }

    /// The part of a long text that a box shows, and how many lines are left out. A command's end says how it went, so
    /// that stays; of a file or a list the beginning does.
    static func bounded(_ text: String, keepsEnd: Bool, lines limit: Int = 400, bytes: Int = 40_000) -> (text: String, leftOut: Int) {
        let trimmed = text.trimmingCharacters(in: .newlines)
        let all = trimmed.split(separator: "\n", omittingEmptySubsequences: false)
        var kept = keepsEnd ? all.suffix(limit) : all.prefix(limit)
        var size = kept.reduce(0) { $0 + $1.utf8.count + 1 }
        while size > bytes, kept.count > 1 {
            size -= (keepsEnd ? kept.removeFirst() : kept.removeLast()).utf8.count + 1
        }
        var shown = kept.joined(separator: "\n")
        let cut = shown.utf8.count > bytes
        // One endless line, such as a packed script.
        if cut { shown = keepsEnd ? "…" + shown.suffix(bytes / 4) : shown.prefix(bytes / 4) + "…" }
        return (shown, all.count - kept.count)
    }
}
