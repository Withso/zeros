import Foundation
import ZerosCore

/// A tool row as the Mac's sidebar chat draws it: an icon, what the agent did, its target, then a result.
/// Built from the stored message's fields, so a long command or script never becomes the row's title.
nonisolated struct ToolFace: Equatable, Sendable {
    enum Icon: String, Sendable {
        case read = "z-tool-read", edit = "z-tool-edit", terminal = "z-tool-terminal", search = "z-tool-search"
        case list = "lucide-folder", web = "lucide-globe", fetch = "z-tool-fetch", agent = "z-tool-subagent"
        case mcp = "z-tool-mcp", skill = "lucide-sparkles", mode = "lucide-shield", wait = "lucide-hourglass"
        case thinking = "z-tool-thinking", image = "lucide-image", other = "lucide-wrench"
    }

    /// What a folded run counts the row as: "Explored 4 files, ran 2 commands".
    enum Activity: Sendable { case explored, ran, edited, other }

    let icon: Icon
    let label: String
    let target: String?
    /// The target is a file name, drawn as a tag.
    let targetIsFile: Bool
    /// The file's full path when the target is a file name: two files can share a name.
    let path: String?
    /// The target is code (a command, pattern or path), drawn in mono.
    let targetIsCode: Bool
    let trailing: String?
    let added: Int?
    let removed: Int?
    /// The step failed: its row says "<label> failed" in red, with the exit code when the command gave one.
    let failed: Bool
    let activity: Activity
    /// Pending or in progress. Only a live turn draws it running: an interrupted turn leaves rows that never settle.
    var running = false
    /// When the call started and when it first settled, in milliseconds since 1970, where the row says.
    var startedAt: Int?
    var settledAt: Int?
    /// The exit code the command reported, if any.
    var exitCode: Int?

    init(icon: Icon, label: String, target: String? = nil, targetIsFile: Bool = false, path: String? = nil,
         targetIsCode: Bool = false, trailing: String? = nil, added: Int? = nil, removed: Int? = nil,
         failed: Bool = false, activity: Activity = .other) {
        self.icon = icon
        self.label = label
        self.target = target.flatMap { $0.isEmpty ? nil : $0 }
        self.targetIsFile = targetIsFile
        self.path = path
        self.targetIsCode = targetIsCode
        self.trailing = trailing
        self.added = added
        self.removed = removed
        self.failed = failed
        self.activity = activity
    }

    // swiftlint:disable:next cyclomatic_complexity function_body_length
    init(fields f: [String: CloudJSONValue]) {
        let title = f["title"]?.text ?? ""
        let input = f["rawInput"]?.objectValue ?? [:]
        let failed = f["status"]?.text == "failed"
        // A provider's title stands in only when the input names nothing; even then only its first line shows.
        let described = Self.placeholder(title) ? nil : Self.oneLine(title, limit: 120)
        func pick(_ keys: String...) -> String? {
            keys.lazy.compactMap { input[$0]?.text?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
        }
        switch f["toolKind"]?.text {
        case "read":
            let path = pick("file_path", "path", "filePath", "target_file")
            let image = path.map(Self.isImage) ?? false
            let lines = image || failed ? nil : Self.lineCount(f["rawOutput"])
            self.init(icon: image ? .image : .read, label: image ? String(localized: "Read image") : String(localized: "Read"),
                      target: path.map(Self.basename) ?? described, targetIsFile: path != nil,
                      trailing: lines.map { String(localized: "\($0) lines") }, failed: failed, activity: .explored)
        case "edit":
            let path = pick("file_path", "path", "filePath", "target_file")
            let diff = Self.diffCounts(f, input: input)
            self.init(icon: .edit, label: String(localized: "Edit"), target: path.map(Self.basename) ?? described,
                      targetIsFile: path != nil, path: path, added: diff?.added, removed: diff?.removed, failed: failed,
                      activity: .edited)
        case "delete":
            let path = pick("file_path", "path")
            self.init(icon: .edit, label: String(localized: "Delete"), target: path.map(Self.basename) ?? described,
                      targetIsFile: path != nil, path: path, failed: failed, activity: .edited)
        case "move":
            self.init(icon: .edit, label: String(localized: "Move"), target: described, failed: failed, activity: .edited)
        case "execute":
            let command = Self.command(input["command"] ?? input["cmd"] ?? input["script"]) ?? described
            let description = pick("description").map { Self.oneLine($0, limit: 120) }
            self.init(icon: .terminal, label: description ?? String(localized: "Run"),
                      target: description == nil ? command.map { Self.oneLine($0, limit: 300) } : nil, targetIsCode: true,
                      failed: failed, activity: .ran)
        case "search":
            let glob = input["globPattern"] != nil || title.hasPrefix("Glob") || title.hasPrefix("Searching for ")
            let pattern = pick("globPattern", "pattern", "query", "regex")
            self.init(icon: .search, label: String(localized: "Search"),
                      target: pattern.map { glob ? Self.oneLine($0, limit: 80) : "\"\(Self.oneLine($0, limit: 80))\"" } ?? described,
                      targetIsCode: pattern != nil, failed: failed, activity: .explored)
        case "list":
            let path = pick("path", "dir", "directory", "file_path")
            self.init(icon: .list, label: String(localized: "List"), target: path ?? described, targetIsCode: path != nil,
                      failed: failed, activity: .explored)
        case "web_search":
            let action = input["action"]?.objectValue ?? [:]
            let query = pick("query", "q") ?? action["query"]?.text
            self.init(icon: .web, label: String(localized: "Web search"),
                      target: query.map { Self.oneLine($0, limit: 80) } ?? described, targetIsCode: query != nil, failed: failed,
                      activity: .explored)
        case "fetch":
            let url = pick("url", "URL").map { $0.replacingOccurrences(of: #"^https?://"#, with: "", options: .regularExpression) }
            self.init(icon: .fetch, label: String(localized: "Fetch"), target: url.map { Self.oneLine($0, limit: 80) } ?? described,
                      targetIsCode: url != nil, failed: failed, activity: .explored)
        case "subagent", "task":
            let task = pick("description", "prompt", "task", "subagent_type")
            self.init(icon: .agent, label: String(localized: "Agent"), target: task.map { Self.oneLine($0, limit: 80) } ?? described,
                      failed: failed)
        case "mcp":
            let app = input["appContext"]?.objectValue
            self.init(icon: .mcp, label: app?["appName"]?.text ?? "MCP",
                      target: app?["actionName"]?.text ?? described, failed: failed)
        case "skill":
            self.init(icon: .skill, label: String(localized: "Skill"), target: pick("skill", "command", "name") ?? described,
                      targetIsCode: true, failed: failed)
        case "tool_search":
            let query = pick("query") ?? ""
            let selected = query.hasPrefix("select:")
                ? query.dropFirst(7).split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) } : []
            self.init(icon: .other, label: selected.count > 1 ? String(localized: "Loading tools")
                        : selected.isEmpty ? String(localized: "Finding tools") : String(localized: "Loading tool"),
                      target: selected.isEmpty ? (query.isEmpty ? described : "\"\(Self.oneLine(query, limit: 60))\"")
                        : selected.joined(separator: ", "), targetIsCode: true, failed: failed)
        case "switch_mode":
            self.init(icon: .mode, label: String(localized: "Switch mode"), target: described, failed: failed)
        case "think":
            self.init(icon: .thinking, label: String(localized: "Thinking"), target: described, failed: failed)
        default:
            self.init(icon: .other, label: described ?? String(localized: "Tool"), failed: failed)
        }
        running = ["pending", "in_progress"].contains(f["status"]?.text ?? "")
        startedAt = f["createdAt"]?.milliseconds
        settledAt = f["settledAt"]?.milliseconds
        exitCode = Self.exitCode(f["rawOutput"])
    }

    /// What the row says: "Lint failed" for a step that failed, as on the Chat board.
    var title: String { failed ? String(localized: "\(label) failed") : label }

    /// How long a finished command or agent took: "48s", "1m 02s". Other steps show what they found instead.
    var duration: String? {
        guard !running, !failed, icon == .terminal || icon == .agent, let startedAt, let settledAt else { return nil }
        return runDuration(milliseconds: settledAt - startedAt)
    }

    /// The row's result on the right: "exit 1" for a command that failed, else its count or how long it took.
    var result: String? {
        if failed { return exitCode.flatMap { $0 == 0 ? nil : "exit \($0)" } }
        return trailing ?? duration
    }

    /// The exit code in a command's output: at its top, or inside the `value`, `success` or `result.value` envelope a
    /// provider wraps it in, as the Mac reads it.
    static func exitCode(_ output: CloudJSONValue?) -> Int? {
        guard let outer = output?.objectValue else { return nil }
        let inner = [outer, outer["value"]?.objectValue, outer["success"]?.objectValue,
                     outer["result"]?.objectValue?["value"]?.objectValue]
        return inner.lazy.compactMap { $0?["exitCode"]?.integer }.first
    }

    static func placeholder(_ title: String) -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || trimmed.range(of: #"^(Reading|Editing|Writing|Running|Searching|Listing|Fetching)( file| command)?$"#,
                                                options: .regularExpression) != nil
    }

    /// The first line, with runs of spaces folded, ending in an ellipsis past the limit.
    static func oneLine(_ text: String, limit: Int) -> String {
        let first = text.split(whereSeparator: \.isNewline).first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? ""
        let folded = first.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let more = text.contains(where: \.isNewline) && text.split(whereSeparator: \.isNewline).count > 1
        if folded.count > limit { return String(folded.prefix(limit)) + "…" }
        return more ? folded + " …" : folded
    }

    static func basename(_ path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }

    static func isImage(_ path: String) -> Bool {
        ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "heif"]
            .contains(path.split(separator: ".").last?.lowercased() ?? "")
    }

    /// A command as typed: `bash -lc "<script>"` shows only the script; nothing is evaluated.
    static func command(_ value: CloudJSONValue?) -> String? {
        switch value {
        case .string(let text): return text.isEmpty ? nil : text
        case .array(let parts):
            let words = parts.compactMap(\.text)
            guard words.count == parts.count, let first = words.first else { return nil }
            if first.range(of: #"^(.*/)?(ba|z|da|k)?sh$"#, options: .regularExpression) != nil {
                var index = 1
                while index < words.count, words[index] == "-l" || words[index] == "-i" { index += 1 }
                if index + 2 == words.count, words[index].range(of: #"^-[li]*c[li]*$"#, options: .regularExpression) != nil {
                    return words[index + 1]
                }
            }
            return words.joined(separator: " ")
        default: return nil
        }
    }

    static func lineCount(_ output: CloudJSONValue?) -> Int? {
        guard let text = output?.text ?? output?.blockText else { return nil }
        if text.isEmpty { return 0 }
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).count
        return text.last?.isNewline == true ? lines - 1 : lines
    }

    /// Lines added and removed, from the edit's diff blocks or its old and new strings, counted against their
    /// longest common run of lines. A very large edit counts its changed middle whole.
    static func diffCounts(_ f: [String: CloudJSONValue], input: [String: CloudJSONValue]) -> (added: Int, removed: Int)? {
        var pairs: [(String, String)] = []
        if case .array(let blocks) = f["content"] {
            for block in blocks {
                guard let item = block.objectValue, item["type"]?.text == "diff", let new = item["newText"]?.text else { continue }
                pairs.append((item["oldText"]?.text ?? "", new))
            }
        }
        if pairs.isEmpty, let new = input["new_string"]?.text { pairs.append((input["old_string"]?.text ?? "", new)) }
        guard !pairs.isEmpty else { return nil }
        var added = 0
        var removed = 0
        for (old, new) in pairs {
            var a = old.isEmpty ? [] : old.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            var b = new.isEmpty ? [] : new.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            while let x = a.first, let y = b.first, x == y { a.removeFirst(); b.removeFirst() }
            while let x = a.last, let y = b.last, x == y { a.removeLast(); b.removeLast() }
            let common = a.count * b.count <= 250_000 ? Self.commonLines(a, b) : 0
            added += b.count - common
            removed += a.count - common
        }
        return (added, removed)
    }

    /// The length of the longest common subsequence of lines, in one row of memory.
    static func commonLines(_ a: [Substring], _ b: [Substring]) -> Int {
        guard !a.isEmpty, !b.isEmpty else { return 0 }
        var row = [Int](repeating: 0, count: b.count + 1)
        for x in a {
            var diagonal = 0
            for (j, y) in b.enumerated() {
                let above = row[j + 1]
                row[j + 1] = x == y ? diagonal + 1 : max(row[j], above)
                diagonal = above
            }
        }
        return row[b.count]
    }
}

/// "Explored 4 files, ran 2 commands" for a run of tool rows, as the Mac folds a finished run.
nonisolated func runSummary(_ faces: [ToolFace]) -> String {
    let explored = faces.filter { $0.activity == .explored }.count
    let ran = faces.filter { $0.activity == .ran }.count
    let edited = faces.filter { $0.activity == .edited }.count
    let other = faces.count - explored - ran - edited
    var parts: [String] = []
    if explored > 0 { parts.append(explored == 1 ? String(localized: "explored 1 file") : String(localized: "explored \(explored) files")) }
    if edited > 0 { parts.append(edited == 1 ? String(localized: "edited 1 file") : String(localized: "edited \(edited) files")) }
    if ran > 0 { parts.append(ran == 1 ? String(localized: "ran 1 command") : String(localized: "ran \(ran) commands")) }
    if other > 0 { parts.append(other == 1 ? String(localized: "used 1 tool") : String(localized: "used \(other) tools")) }
    let sentence = parts.joined(separator: ", ")
    return sentence.prefix(1).uppercased() + sentence.dropFirst()
}

/// How long a step or a run took, as on the Chat board: "12s", "1m 02s", "1h 05m". Nothing under a second.
nonisolated func runDuration(milliseconds: Int) -> String? {
    let seconds = milliseconds / 1000
    guard seconds > 0 else { return nil }
    if seconds < 60 { return "\(seconds)s" }
    if seconds < 3600 { return "\(seconds / 60)m " + String(format: "%02ds", seconds % 60) }
    return "\(seconds / 3600)h " + String(format: "%02dm", seconds / 60 % 60)
}

/// How long a whole turn worked, for its footer: "12s", "6m", "1h 5m", as on the Chat board.
nonisolated func workedDuration(milliseconds: Int) -> String? {
    let seconds = milliseconds / 1000
    guard seconds > 0 else { return nil }
    if seconds < 60 { return "\(seconds)s" }
    if seconds < 3600 { return "\(seconds / 60)m" }
    let minutes = seconds / 60 % 60
    return minutes == 0 ? "\(seconds / 3600)h" : "\(seconds / 3600)h \(minutes)m"
}

/// How long something took, in words for VoiceOver: "8 seconds", "2 minutes, 14 seconds". Nothing under a second.
nonisolated func spokenDuration(milliseconds: Int) -> String? {
    let seconds = milliseconds / 1000
    guard seconds > 0 else { return nil }
    return Duration.seconds(seconds).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide))
}

extension CloudJSONValue {
    nonisolated var text: String? { if case .string(let text) = self { text } else { nil } }
    /// A whole number, written as an integer or as a number with no fraction.
    nonisolated var integer: Int? {
        switch self {
        case .integer(let value): return Int(exactly: value)
        case .number(let value): return value.rounded() == value ? Int(exactly: value) : nil
        default: return nil
        }
    }
    /// A time in milliseconds since 1970, or a duration in milliseconds, as the transcript stores them. A value past
    /// 10^15 (some 30,000 years) is bad data and reads as none, so it can't trap here or in a difference of two.
    nonisolated var milliseconds: Int? {
        let limit = 1e15
        switch self {
        case .integer(let value): return abs(Double(value)) <= limit ? Int(exactly: value) : nil
        case .number(let value): return value.isFinite && abs(value) <= limit ? Int(exactly: value.rounded(.down)) : nil
        default: return nil
        }
    }
    nonisolated var objectValue: [String: CloudJSONValue]? { if case .object(let object) = self { object } else { nil } }
    /// Text from content blocks, `[{type: "text", text}]` or `[{type: "content", content: {type: "text", text}}]`.
    nonisolated var blockText: String? {
        guard case .array(let items) = self else { return nil }
        let parts = items.compactMap { item -> String? in
            if let text = item.text { return text }
            guard let outer = item.objectValue else { return nil }
            let block = outer["type"]?.text == "content" ? outer["content"]?.objectValue ?? [:] : outer
            return block["type"]?.text == "text" ? block["text"]?.text : nil
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n")
    }
}
