import Foundation
import ZerosCore

/// What an approval's card says and offers, worked out from what the workspace sent. Pure: the card only draws it. The
/// words and their order are the Mac's (`describePermission` in permission-card.tsx).
nonisolated struct SessionApprovalFace: Equatable, Sendable {
    /// What stands in the middle of the card.
    enum Subject: Equatable, Sendable {
        /// A command, an address or a path, as it is.
        case box(String)
        case files(SessionChangePreview)
        /// What a tool is called with.
        case values([SessionCallValue])
    }

    /// One of the card's two buttons.
    struct Answer: Equatable, Sendable {
        let option: LiveApproval.Option
        /// Another word than "Deny" where the provider's option does more than deny this once, as Codex's "Cancel" does.
        var name: String?
    }

    /// A line of the round button's menu.
    struct Way: Equatable, Sendable, Identifiable {
        enum Kind: Equatable, Sendable {
            /// Remembered by this phone.
            case chat
            /// Kept in the workspace. The provider's own name stands where it reaches further than a call like this one.
            case project(name: String?)
            /// A rule the provider keeps for this command, or for the first words of it.
            case command(String)
            /// Anything else under the provider's own name, since only that says how far it goes.
            case other
        }

        let option: LiveApproval.Option
        let kind: Kind
        var id: String { option.id }
        /// It holds for a place, the chat or the project, and not by a rule.
        var isPlace: Bool {
            switch kind {
            case .chat, .project: true
            case .command, .other: false
            }
        }
    }

    let title: String
    let subject: Subject
    /// Short facts under the box, each on its own line.
    let facts: [String]
    let note: String?
    let deny: Answer?
    let allow: Answer?
    /// The provider's own options as buttons, when it offers neither to allow nor to deny once.
    let own: [LiveApproval.Option]
    /// The ways that hold for the chat or the project, over the provider's own rules.
    let ways: [Way]
    let rules: [Way]

    /// False for an ask with nothing this app may answer: the Mac takes it.
    var answerable: Bool { deny != nil || allow != nil || !own.isEmpty }

    /// What it is about in one line, for the small card while you write.
    var line: String? {
        switch subject {
        case .box(let text): ToolFace.oneLine(text, limit: 200)
        case .files(let preview): preview.files.map(\.label).joined(separator: ", ")
        case .values: nil
        }
    }

    init(_ approval: LiveApproval, workspace: String? = nil, row: [String: CloudJSONValue]? = nil) {
        let call = approval.call
        let reason = approval.summary ?? call.input["reason"]?.text.flatMap(Self.filled).map { String($0.prefix(300)) }
        let words: String
        var facts = approval.facts.map { Self.fact($0, workspace: workspace) }
        let access = Self.writeAccess(approval, workspace: workspace)
        if let used = SessionConnectedTool(approval) {
            words = String(localized: "\(used.server) wants to use “\(used.tool)”")
            let values = SessionCallValue.rows(call.input)
            subject = values.isEmpty ? .box(used.tool) : .values(values)
            // The title names the tool already.
            facts.removeAll { $0 == approval.tool?.tool }
            if let account = approval.tool?.account { facts.append(String(localized: "As \(account)")) }
            // A tool's "description" is one of its values, not what the agent says about the call.
            note = nil
        } else if let text = approval.text {
            words = String(localized: "Do you want to allow this action?")
            subject = .box(text)
            note = nil
        } else if let access {
            words = String(localized: "Do you want to allow write access outside the workspace?")
            subject = .box(access)
            // The workspace repeats the path as a fact.
            facts = []
            note = reason
        } else if approval.isCommand || call.kind == "execute" || call.title.lowercased() == "bash" {
            words = String(localized: "Do you want to run this command?")
            subject = .box((approval.isCommand ? approval.detail : nil) ?? call.title)
            // Words for a terminal that already runs are no new command.
            if call.input["approvalKind"]?.text == "writeStdin", approval.isCommand { facts.insert(call.title, at: 0) }
            let folder = SessionPath.place(call.input["cwd"]?.text.flatMap(Self.filled), workspace: workspace)
            note = switch (folder, reason) {
            case let (folder?, reason?): String(localized: "In \(folder). \(reason)")
            case let (folder?, nil): String(localized: "In \(folder)")
            case (nil, _): reason
            }
        } else if Self.isEdit(call) {
            let preview = SessionChangePreview(approval, workspace: workspace, row: row)
            let count = preview?.files.count ?? 1
            words = count > 1 ? sessionCounted("Apply changes to ^[\(count) file](inflect: true)?")
                : String(localized: "Do you want to apply this change?")
            subject = preview.map(Subject.files) ?? .box(call.title)
            note = reason
        } else {
            words = String(localized: "Do you want to allow this action?")
            let paths = SessionChangePreview.paths(call.input).map { SessionPath.short($0, workspace: workspace) }
            let values = SessionCallValue.rows(call.input, without: ["description", "reason"])
            if !paths.isEmpty {
                subject = .box(paths.joined(separator: "\n"))
            } else if let detail = approval.detail {
                subject = .box(detail)
            } else {
                subject = values.isEmpty ? .box(call.title) : .values(values)
            }
            note = reason ?? (subject == .box(call.title) ? nil : call.title)
        }
        self.facts = facts
        title = approval.heading ?? words

        let stop = approval.deny.map { Answer(option: $0) }
            ?? Self.refusal(approval.offered).map { Answer(option: $0, name: $0.name) }
        if approval.allowOnce == nil, approval.deny == nil {
            own = approval.unknown.isEmpty ? approval.offered : approval.unknown
            deny = nil
            allow = nil
            ways = []
            rules = []
        } else {
            own = []
            deny = stop
            allow = approval.allowOnce.map { Answer(option: $0) }
            // Write access outside the workspace is given once, or not at all.
            let longer = access != nil || approval.redactedCommand ? [] : approval.offered.filter { $0.id != stop?.option.id }.map { option in
                Way(option: option, kind: Self.kind(of: option, in: approval))
            }
            ways = longer.filter(\.isPlace)
            rules = longer.filter { !$0.isPlace }
        }
    }

    /// Without a plain "deny", what ends this call and no more, as Codex's "Cancel": before one that also blocks a host.
    private static func refusal(_ options: [LiveApproval.Option]) -> LiveApproval.Option? {
        let refusals = options.filter { $0.kind == .rejectAlways }
        return refusals.first { !$0.id.hasPrefix("applyNetworkPolicyAmendment") } ?? refusals.first
    }

    private static func kind(of option: LiveApproval.Option, in approval: LiveApproval) -> Way.Kind {
        switch option.kind {
        case .allowAlways where LiveAllowance(approval)?.option(for: approval)?.id == option.id: return .chat
        // One about edits is named "Allow all edits in this workspace".
        case .allowAlwaysProject: return .project(name: isEdit(approval.call) ? option.name : nil)
        default: return rule(option, in: approval).map(Way.Kind.command) ?? .other
        }
    }

    /// The words a remembered command rule is about: often fewer than the whole command, so the menu shows these.
    private static func rule(_ option: LiveApproval.Option, in approval: LiveApproval) -> String? {
        let parts = option.id.split(separator: ":")
        guard parts.count == 2, parts[0] == "acceptWithExecpolicyAmendment", let index = Int(parts[1]),
              let choices = approval.call.input["availableDecisions"]?.arrayValue, choices.indices.contains(index)
        else { return nil }
        let amendment = choices[index].objectValue?["acceptWithExecpolicyAmendment"]?.objectValue
        return ToolFace.command(amendment?["execpolicy_amendment"])
    }

    /// The one folder a Codex command asks to write to outside the workspace. It comes relative to where the command runs.
    private static func writeAccess(_ approval: LiveApproval, workspace: String?) -> String? {
        guard approval.call.kind == "execute", let path = approval.call.input["codexWriteAccessPath"]?.text.flatMap(filled)
        else { return nil }
        return SessionPath.short(SessionPath.resolved(path, from: approval.call.input["cwd"]?.text), workspace: workspace)
    }

    /// "Write · /home/user/.cache" as "Write: ~/.cache": a lone dot in small text fails the contrast check.
    private static func fact(_ text: String, workspace: String?) -> String {
        text.components(separatedBy: " · ").map { SessionPath.short($0, workspace: workspace) }.joined(separator: ": ")
    }

    /// In the cloud Claude's calls all come with the kind "other", so the tool's own name decides too.
    private static func isEdit(_ call: LiveApproval.Call) -> Bool {
        call.kind == "edit" || ["write", "edit", "multiedit", "notebookedit"].contains(call.title.lowercased())
    }

    private static func filled(_ text: String) -> String? {
        let line = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return line.isEmpty ? nil : line
    }
}

/// The server and tool a call goes to, in words: "Linear" and "Create issue".
nonisolated struct SessionConnectedTool: Equatable, Sendable {
    let server: String
    let tool: String

    /// Nil for the agent's own tools. Claude names a connected tool `mcp__linear__create_issue`; a server set up in Zeros
    /// carries its id at the end of its name.
    init?(_ approval: LiveApproval) {
        if let named = approval.tool {
            server = named.server
            tool = Self.words(named.tool)
            return
        }
        guard let match = approval.call.title.wholeMatch(of: #/(?:MCP )?mcp__(.+?)__(.+)/#) else { return nil }
        let name = match.1.replacing(#/_[0-9a-f]{32}$/#, with: "").replacing("_", with: " ")
        server = Self.capitalized(String(name))
        tool = Self.words(String(match.2))
    }

    /// "create_issue" and "createIssue" as "Create issue". Words like "PR" and "GitHub" stay as they are, and so does a
    /// name that is written in words already.
    static func words(_ name: String) -> String {
        guard !name.contains(where: \.isWhitespace) else { return capitalized(name) }
        // Only a name in one piece is taken apart at its capitals, so that "get_GitHub_PR" keeps "GitHub".
        let joined = name.replacing(#/[_\-.]+/#, with: " ")
        let spaced = joined == name ? name.replacing(#/([a-z0-9])([A-Z])/#) { "\($0.1) \($0.2)" } : joined
        let parts = spaced.split(separator: " ").map { $0.wholeMatch(of: #/[A-Z][a-z]+/#) == nil ? String($0) : $0.lowercased() }
        return parts.isEmpty ? name : capitalized(parts.joined(separator: " "))
    }

    private static func capitalized(_ text: String) -> String { text.prefix(1).uppercased() + text.dropFirst() }
}

/// One value a tool is called with, as a row: "Issue title", "Old loader in Search".
nonisolated struct SessionCallValue: Equatable, Sendable, Identifiable {
    /// Rows on the card before "3 more".
    static let shown = 6
    /// A longer value is cut: it is there to be looked over, not to be read as a file.
    static let limit = 2_000

    /// The name as the tool knows it.
    let id: String
    let name: String
    let text: String

    /// The order the agent wrote them in doesn't arrive, so a title comes first and long texts come last.
    static func rows(_ input: [String: CloudJSONValue], without hidden: Set<String> = []) -> [Self] {
        input.filter { !hidden.contains($0.key) }
            .map { key, value in
                let text = plain(value)
                let long = text.count > 60 || text.contains(where: \.isNewline)
                let title = ["name", "subject"].contains(key.lowercased()) || key.lowercased().hasSuffix("title")
                return (rank: title ? 0 : long ? 2 : 1, row: Self(id: key, name: SessionConnectedTool.words(key), text: text))
            }
            .sorted { ($0.rank, $0.row.id) < ($1.rank, $1.row.id) }
            .map(\.row)
    }

    private static func plain(_ value: CloudJSONValue) -> String {
        let text: String
        if let words = value.text, !words.isEmpty {
            text = words
        } else {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            text = (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        }
        return text.count > limit ? text.prefix(limit) + "…" : text
    }
}

/// Paths of a cloud workspace's machine as a person reads them.
nonisolated enum SessionPath {
    /// The machine's home folder. It holds one workspace, in a folder named after its repository or its project.
    static let home = "/home/user"

    /// From the workspace's folder on when the path lies in it, else from "~/" on when it lies in the home folder.
    static func short(_ path: String, workspace: String?) -> String {
        if let workspace, let rest = inside(path, workspace: workspace) {
            return rest.isEmpty ? workspace : rest.joined(separator: "/")
        }
        if path == home { return "~" }
        return path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
    }

    /// Where a command runs: the workspace by its name, a folder in it, or a place outside.
    static func place(_ folder: String?, workspace: String?) -> String? {
        guard let folder else { return workspace }
        guard let workspace, let rest = inside(folder, workspace: workspace) else { return short(folder, workspace: nil) }
        return ([workspace] + rest).joined(separator: "/")
    }

    /// A path written from `folder` on, as a whole one.
    static func resolved(_ path: String, from folder: String?) -> String {
        guard let folder, !path.hasPrefix("/"), !path.hasPrefix("~") else { return path }
        var parts = folder.split(separator: "/")
        for part in path.split(separator: "/") where part != "." {
            if part == ".." { _ = parts.popLast() } else { parts.append(part) }
        }
        return "/" + parts.joined(separator: "/")
    }

    /// The path's parts below the workspace's folder: `~/<owner>/<repository>`, or `~/<project>` with several in it.
    private static func inside(_ path: String, workspace: String) -> [String]? {
        guard path.hasPrefix(home + "/") else { return nil }
        let parts = path.dropFirst(home.count).split(separator: "/").map(String.init)
        let root = parts.prefix(2).lastIndex { $0.caseInsensitiveCompare(workspace) == .orderedSame }
        return root.map { Array(parts[($0 + 1)...]) }
    }
}
