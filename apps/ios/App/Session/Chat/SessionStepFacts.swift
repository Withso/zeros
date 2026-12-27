import Foundation
import ZerosCore

/// The files a step is about.
nonisolated enum SessionStepFiles {
    /// Codex reads files with commands and says which. Empty when a command did anything else too.
    static func reads(_ row: SessionRow) -> [String] {
        guard row.toolKind == "execute", let actions = row.input["commandActions"]?.arrayValue, !actions.isEmpty else { return [] }
        let paths = actions.map { action -> String? in
            guard let fields = action.objectValue, fields["type"]?.text == "read" else { return nil }
            return fields.words("path", "name")
        }
        guard !paths.contains(nil) else { return [] }
        return unique(paths.compactMap { $0 })
    }

    static func paths(_ row: SessionRow) -> [String] {
        let reads = reads(row)
        if !reads.isEmpty { return reads }
        if let path = row.input.path { return [path] }
        let changed = (row.input["changes"]?.arrayValue ?? []) + (row.fields["content"]?.arrayValue ?? []).filter {
            $0.objectValue?["type"]?.text == "diff"
        }
        return unique(changed.compactMap { $0.objectValue?["path"]?.text })
    }

    private static func unique(_ paths: [String]) -> [String] {
        var seen: Set<String> = []
        return paths.filter { seen.insert($0).inserted }
    }
}

/// A command as it was typed. Agents put a shell around it, which is taken off; nothing is ever run or worked out here.
nonisolated enum SessionCommand {
    static func typed(_ row: SessionRow) -> String? {
        switch row.input["command"] ?? row.input["cmd"] ?? row.input["script"] {
        case .string(let line): return line.isEmpty ? nil : words(of: line).flatMap(script) ?? line
        case .array(let parts):
            let words = parts.compactMap(\.text)
            guard !words.isEmpty, words.count == parts.count else { return nil }
            return script(words) ?? words.map(quoted).joined(separator: " ")
        default: return nil
        }
    }

    /// `bash -lc "<script>"` and nothing more.
    private static func script(_ words: [String]) -> String? {
        guard let shell = words.first, shell.wholeMatch(of: #/(?:.*\/)?(?:ba|z|da|k)?sh/#) != nil else { return nil }
        let rest = words.dropFirst().drop { $0 == "-l" || $0 == "-i" }
        guard rest.count == 2, let flag = rest.first, flag.wholeMatch(of: #/-[li]*c[li]*/#) != nil else { return nil }
        return rest.last
    }

    private static func quoted(_ word: String) -> String {
        word.wholeMatch(of: #/[\w.\/:=+-]+/#) != nil ? word : "'" + word.replacing("'", with: "'\\''") + "'"
    }

    /// The words of a line in which the shell would change nothing. Nil as soon as it would: then the line stays as it is,
    /// because taking something off could change what it seems to do.
    private static func words(of line: String) -> [String]? {
        guard line.contains("sh ") else { return nil }
        var words: [String] = [], word = "", started = false
        var quote: Character?
        var rest = Substring(line)
        while let character = rest.popFirst() {
            if quote == "'" {
                if character == "'" { quote = nil } else { word.append(character) }
            } else if character == "\\" {
                guard let next = rest.popFirst() else { return nil }
                if quote == "\"", !"$`\"\\\n".contains(next) { word.append("\\") }
                if next != "\n" { word.append(next) }
                started = true
            } else if character == quote {
                quote = nil
            } else if quote == nil, character == "'" || character == "\"" {
                quote = character
                started = true
            } else if character == "$" || character == "`" || (quote == nil && ";&|<>()*?[]{}~#".contains(character)) {
                return nil
            } else if quote == nil, character.isWhitespace {
                if started { words.append(word) }
                word = ""
                started = false
            } else {
                word.append(character)
                started = true
            }
        }
        guard quote == nil else { return nil }
        return started ? words + [word] : words
    }
}

/// A tool of a connected server: which server, and what it did there.
nonisolated enum SessionConnector {
    static func identity(_ row: SessionRow) -> (server: String, tool: String)? {
        let input = row.input, app = input["appContext"]?.objectValue ?? [:]
        let known = names(row)
        let server = app.words("appName") ?? input["_zerosToolArtwork"]?.objectValue?.words("name") ?? known?.server
        guard let server, let tool = app.words("actionName") ?? known?.tool else { return nil }
        return (SessionStepWords.server(server), SessionStepWords.tool(tool))
    }

    /// The tools that Zeros gives every agent, by the tool's own name. Nil for another server's.
    static func own(_ row: SessionRow) -> String? {
        guard let known = names(row), ["zeros_workspace", "design-draft"].contains(known.server) else { return nil }
        return known.tool
    }

    /// Codex names both; Cursor in other fields; Claude writes them as `mcp__linear__get_issue`.
    private static func names(_ row: SessionRow) -> (server: String, tool: String)? {
        let input = row.input
        if let server = input["server"]?.text, let tool = input["tool"]?.text { return split(server, tool) }
        if let server = input["providerIdentifier"]?.text, !server.hasPrefix("mcp__"), let tool = input["toolName"]?.text {
            return split(server, tool)
        }
        for name in [input["toolName"]?.text, input["providerIdentifier"]?.text, row.title] {
            guard let match = name?.wholeMatch(of: #/\s*(?:MCP )?mcp__(.+?)__(.+?)\s*/#) else { continue }
            return split(String(match.1), String(match.2))
        }
        return nil
    }

    /// One server of Zeros can stand for several, and then says which.
    private static func split(_ server: String, _ tool: String) -> (server: String, tool: String) {
        guard server == "zeros-gateway", let parts = tool.firstRange(of: "__") else { return (server, tool) }
        return (String(tool[..<parts.lowerBound]), String(tool[parts.upperBound...]))
    }

    /// The values it was called with. Codex and Cursor put them in a field, Claude has nothing else.
    static func arguments(_ row: SessionRow) -> CloudJSONValue? {
        row.input["arguments"] ?? row.input["args"] ?? (row.input["server"] == nil && row.input["toolName"] == nil ? row.fields["rawInput"] : nil)
    }
}

/// Zeros' own tool that opens a pull request, as each agent spells it.
nonisolated enum SessionPullRequestReader {
    private static let titles: Set<String> = ["mcp__zeros__open_pull_request", "zeros:open_pull_request", "MCP open_pull_request",
                                              "zeros_open_pull_request"]

    static func name(_ row: SessionRow) -> SessionStepName? {
        guard titles.contains(row.title) else { return nil }
        let doing = String(localized: "Opening a pull request")
        let said = SessionStepOutput.text(row)
        guard let match = said.firstMatch(of: #/(Opened pull request|already has pull request) #(\d+)/#) else {
            return SessionStepName(.pullRequest, String(localized: "Opened a pull request"), doing)
        }
        let number = String(match.2)
        let title = match.1 == "Opened pull request" ? String(localized: "Opened pull request #\(number)")
            : String(localized: "Updated pull request #\(number)")
        return SessionStepName(.pullRequest, title, doing)
    }
}

/// The agent's own list of what is to do.
nonisolated struct SessionTodoList: Equatable, Sendable {
    struct Item: Equatable, Sendable {
        var text: String
        var done: Bool
    }

    var items: [Item]

    /// "3 of 5".
    var note: String? {
        items.isEmpty ? nil : String(localized: "\(items.count(where: \.done)) of \(items.count)")
    }

    init(items: [Item]) { self.items = items }

    /// A row that holds the whole list. Nil for one that changes a single task.
    init?(_ row: SessionRow) {
        let input = row.input
        guard let list = (input["todos"] ?? input["plan"] ?? row.outputValue?["todos"])?.arrayValue else { return nil }
        items = list.compactMap(\.objectValue).compactMap { fields in
            guard let text = fields.words("content", "step", "title", "subject") else { return nil }
            let status = fields["status"]?.text?.lowercased() ?? ""
            return Item(text: text, done: status.hasSuffix("completed") || status == "done")
        }
    }
}

/// Claude changes its list one task at a time, so how far it is comes only out of all its rows until then.
nonisolated struct SessionTodoRecord {
    private var order: [String] = []
    private var tasks: [String: SessionTodoList.Item] = [:]

    /// The list as it stands after this row. Nil for any other row.
    mutating func take(_ row: SessionRow) -> SessionTodoList? {
        guard row.toolKind == "task_create" || row.toolKind == "task_update" else { return nil }
        if !row.hasFailed { apply(row) }
        return SessionTodoList(items: order.compactMap { tasks[$0] })
    }

    private mutating func apply(_ row: SessionRow) {
        let input = row.input, output = row.output, made = output["task"]?.objectValue ?? [:]
        let key = Self.id(input["taskId"]) ?? Self.id(output["taskId"]) ?? Self.id(made["id"])
            ?? SessionStepOutput.text(row).firstMatch(of: #/(?i)\btask\s+#?([\w.-]+)/#).map { String($0.1) } ?? row.callID
        let status = input["status"]?.text ?? output["statusChange"]?.objectValue?["to"]?.text
        if status == "deleted" {
            tasks[key] = nil
            order.removeAll { $0 == key }
            return
        }
        guard let text = input.words("subject") ?? made.words("subject") ?? tasks[key]?.text else { return }
        if tasks[key] == nil { order.append(key) }
        tasks[key] = .init(text: text, done: status.map { $0 == "completed" } ?? tasks[key]?.done ?? false)
    }

    private static func id(_ value: CloudJSONValue?) -> String? { value?.text ?? value?.integer.map(String.init) }
}
