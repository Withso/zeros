import Foundation
import ZerosCore

nonisolated struct TranscriptText: Equatable, Sendable {
    static let displayLimit = 16 * 1024
    let full: String
    let visible: String
    let truncated: Bool

    init(_ text: String, limit: Int = Self.displayLimit) {
        full = text
        let bytes = text.utf8
        guard var end = bytes.index(bytes.startIndex, offsetBy: limit, limitedBy: bytes.endIndex),
              end != bytes.endIndex else {
            visible = text
            truncated = false
            return
        }
        // A byte budget also bounds a single grapheme with many combining marks.
        while bytes[end] & 0xc0 == 0x80 { bytes.formIndex(before: &end) }
        visible = String(decoding: bytes[..<end], as: UTF8.self)
        truncated = true
    }
}

nonisolated struct TranscriptTool: Equatable, Sendable {
    let callID: String
    let mergeKey: String?
    let title: String
    let kind: String?
    let detail: TranscriptText
    let preview: String
    let fullOutput: String
    /// The row as the Mac draws it.
    let face: ToolFace
    /// A command as typed, for the opened step: "$ pnpm test:ios".
    var command: TranscriptText?
    /// What the step printed, without its input.
    var output = TranscriptText("")
    /// An edit's changed lines, for the opened step.
    var diff: ToolDiff?
}

/// An edit's lines for a row's id and payload: `build` works them out when nothing is kept for that payload yet.
typealias DiffLookup = (_ id: String, _ payload: String, _ build: () -> ToolDiff?) -> ToolDiff?

/// A plan the agent wrote in Plan mode, waiting for approval while `pending`. A plan the workspace set aside (its
/// turn ended before an answer) carries the review id the answer names.
nonisolated struct TranscriptPlan: Equatable, Sendable {
    let text: TranscriptText
    let blocks: [MarkdownBlock]
    let reviewID: String?
    let pending: Bool
}

/// A photo or file sent with a message. History keeps only its name, never the bytes.
nonisolated struct TranscriptAttachment: Equatable, Sendable {
    /// The full name, for Copy.
    let name: String
    /// The name bounded for display.
    let label: String
    let isImage: Bool
}

nonisolated struct TranscriptEntry: Identifiable, Equatable, Sendable {
    enum Content: Equatable, Sendable {
        case user(TranscriptText, [TranscriptAttachment]), assistant(TranscriptText, [MarkdownBlock]), system(TranscriptText)
        case tool(TranscriptTool), thinking(TranscriptText?), question(TranscriptText), plan(TranscriptPlan)
        case notice(TranscriptText, error: Bool), mode(String, TranscriptText?)
        case unsupported, hidden
    }
    let id: String
    let parent: String?
    let content: Content
    /// When the row was stored, in milliseconds; nil when unknown.
    var createdAt: Int?
    /// How long a thought took, in milliseconds: the provider's own figure, else the time until the agent's next step.
    var duration: Int?

    /// `diffs` hands back an edit's lines for this payload, worked out once and kept between rebuilds of the page.
    init(id: String, kind: String, payload: String, createdAt: Int? = nil, markdown: (String, String) -> [MarkdownBlock],
         diffs: DiffLookup = { _, _, build in build() }) {
        self.id = id
        self.createdAt = createdAt
        guard let f = try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data(payload.utf8)) else {
            parent = nil
            content = .unsupported
            return
        }
        parent = f["parentToolId"]?.string
        if f["display"] == .string("quiet") || (kind == "text" && f["retracted"] == .bool(true)) {
            content = .hidden
            return
        }
        if kind == "thinking" || (kind == "text" && f["role"] == .string("thought")) {
            duration = f["durationMs"]?.milliseconds
            if f["redacted"] == .bool(true) { content = .thinking(nil) }
            else if let text = f["text"]?.string { content = .thinking(.init(text)) }
            else { content = .unsupported }
            return
        }
        switch kind {
        case "text":
            guard let text = f["text"]?.string else { content = .unsupported; return }
            let bounded = TranscriptText(text)
            switch f["role"] {
            case .string("user"): content = .user(bounded, Self.attachments(f))
            case .string("agent"), .string("assistant"): content = .assistant(bounded, markdown(id, bounded.visible))
            case .string("system"): content = .system(bounded)
            default: content = .unsupported
            }
        case "tool":
            guard let title = f["title"]?.string, let callID = f["toolCallId"]?.string else { content = .unsupported; return }
            // Claude's ExitPlanMode with a plan body is a plan to review, drawn as its own card.
            if title.caseInsensitiveCompare("ExitPlanMode") == .orderedSame,
               let body = f["rawInput"]?.objectValue?["plan"]?.string,
               !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let text = TranscriptText(body)
                content = .plan(.init(text: text, blocks: markdown(id, text.visible),
                                      reviewID: f["rawOutput"]?.objectValue?["zerosPlanReview"]?.string,
                                      pending: f["status"] == .string("pending")))
                return
            }
            let input = f["rawInput"]?.toolText
            let output = [f["rawOutput"]?.toolText, f["content"]?.toolText].compactMap { $0 }.joined(separator: "\n")
            let detail = TranscriptText([input, output].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n"))
            let preview = TranscriptText(detail.visible, limit: 200).visible.prefix { !$0.isNewline }
            let fields = f["rawInput"]?.objectValue ?? [:]
            let kind = f["toolKind"]?.string
            let command = kind == "execute" ? ToolFace.command(fields["command"] ?? fields["cmd"] ?? fields["script"]) : nil
            content = .tool(.init(callID: callID, mergeKey: f["mergeKey"]?.string,
                                  title: TranscriptText(title, limit: 200).visible,
                                  kind: kind.map { TranscriptText($0, limit: 40).visible },
                                  detail: detail, preview: String(preview), fullOutput: output.isEmpty ? detail.full : output,
                                  face: ToolFace(fields: f),
                                  command: command.map { TranscriptText($0, limit: 4 * 1024) },
                                  output: TranscriptText(output),
                                  diff: kind == "edit" ? diffs(id, payload) { ToolDiff.of(f, input: fields) } : nil))
        case "question":
            guard case let .array(questions) = f["questions"] else { content = .unsupported; return }
            let prompts = questions.compactMap { question -> String? in
                guard case let .object(field) = question else { return nil }
                return field["prompt"]?.string
            }
            content = prompts.isEmpty ? .unsupported : .question(.init(prompts.joined(separator: "\n")))
        case "error_notice":
            guard let message = f["message"]?.string, let severity = f["severity"]?.string,
                  ["warning", "error"].contains(severity) else { content = .unsupported; return }
            content = .notice(.init(message), error: severity == "error")
        case "mode_switch":
            guard f["from"]?.string != nil, let to = f["to"]?.string else { content = .unsupported; return }
            content = .mode(Self.switchedTo(mode: TranscriptText(to, limit: 200).visible),
                            f["reason"]?.string.flatMap { $0.isEmpty ? nil : TranscriptText($0) })
        case "subagent":
            content = parent != nil && (f["marker"] == .string("start") || f["marker"] == .string("end")) ? .hidden : .unsupported
        default: content = .unsupported
        }
    }

    var tool: TranscriptTool? { if case .tool(let tool) = content { tool } else { nil } }

    var isThought: Bool { if case .thinking = content { true } else { false } }

    /// A message you wrote, which starts a turn.
    var isUser: Bool { if case .user = content { true } else { false } }

    /// "Switched to Plan mode", with the mode by the name the composer gives it.
    nonisolated static func switchedTo(mode: String) -> String {
        switch mode {
        case "plan": String(localized: "Switched to Plan mode")
        case "bypass", "bypassPermissions", "danger", "full-access", "agent":
            String(localized: "Switched to Full access")
        case "default", "ask": String(localized: "Switched to Ask")
        case "acceptEdits", "accept-edits": String(localized: "Switched to Accept edits")
        case "auto": String(localized: "Switched to Auto")
        default: String(localized: "Switched to \(mode)")
        }
    }

    var copyText: String {
        switch content {
        case .user(let t, let attachments):
            ([t.full] + attachments.map(\.name)).filter { !$0.isEmpty }.joined(separator: "\n")
        case .assistant(let t, _), .system(let t), .question(let t), .notice(let t, _): t.full
        case .plan(let plan): plan.text.full
        case .tool(let t): [t.title, t.detail.full].filter { !$0.isEmpty }.joined(separator: "\n")
        case .thinking(let text): text?.full ?? String(localized: "Thinking (redacted)")
        case let .mode(label, reason): [label, reason?.full].compactMap { $0 }.joined(separator: "\n")
        case .unsupported: String(localized: "This message isn’t supported in this version")
        case .hidden: ""
        }
    }
}

extension TranscriptEntry {
    /// The message's attachment list, or the attachments among its composed segments.
    nonisolated fileprivate static func attachments(_ fields: [String: CloudJSONValue]) -> [TranscriptAttachment] {
        func parse(_ items: [CloudJSONValue], segments: Bool) -> [TranscriptAttachment] {
            items.prefix(100).compactMap { item in
                guard case .object(let field) = item, let name = field["name"]?.string,
                      !segments || field["type"] == .string("attachment") else { return nil }
                return TranscriptAttachment(name: name, label: TranscriptText(name, limit: 200).visible,
                                            isImage: field["kind"] == .string("image"))
            }
        }
        if case .array(let items) = fields["attachments"], !items.isEmpty { return parse(items, segments: false) }
        if case .array(let items) = fields["segments"] { return parse(items, segments: true) }
        return []
    }
}

private extension CloudJSONValue {
    nonisolated var string: String? { if case .string(let text) = self { text } else { nil } }

    nonisolated var toolText: String? {
        switch self {
        case .string(let text): return text
        case .array(let items):
            return items.compactMap(\.toolText).joined(separator: "\n")
        case .object(let object):
            // Extract display fields, not the stored provider envelope or attachment bytes.
            if object["type"] == .string("content"), case .object(let block) = object["content"],
               block["type"] == .string("text") { return block["text"]?.string }
            return ["command", "file_path", "path", "description", "stdout", "stderr", "text", "report", "message"]
                .compactMap { object[$0]?.string }.joined(separator: "\n")
        default: return nil
        }
    }
}

nonisolated struct TranscriptGroup: Identifiable {
    let id: String
    var entries: [TranscriptEntry]
}

nonisolated struct TranscriptPage: Sendable {
    let read: ChatCacheRead
    var groups: [TranscriptGroup] = []
    var children: [String: [TranscriptEntry]] = [:]
    var predecessors: [String: [TranscriptEntry]] = [:]
    private var presented: [TranscriptEntry] = []
    var copyText: String {
        var pending = groups.flatMap(\.entries)
        var reachable = Set<String>()
        while let entry = pending.popLast() {
            guard reachable.insert(entry.id).inserted else { continue }
            if let tool = entry.tool { pending += children[tool.callID] ?? [] }
            pending += predecessors[entry.id] ?? []
        }
        return presented.lazy.filter { reachable.contains($0.id) }.map(\.copyText).joined(separator: "\n\n")
    }

    /// The groups of the turn at work while one runs: those after the newest message. `delivered`: the message this
    /// phone sent last, while its turn isn't known to have ended. Until the page has it, the turn at work is its own,
    /// with nothing to show yet; once it has it, a newer message after it, from another device, starts the turn at work.
    func turnAtWork(busy: Bool, delivered: String?) -> Set<String> {
        guard busy else { return [] }
        if let delivered, !groups.contains(where: { $0.entries.contains { $0.id == delivered } }) { return [] }
        return Set(groups.reversed().prefix { !$0.entries.contains(where: \.isUser) }.map(\.id))
    }

    init(read: ChatCacheRead, markdown: (String, String) -> [MarkdownBlock], diffs: DiffLookup = { _, _, build in build() }) {
        self.read = read
        guard let snapshot = read.snapshot else { return }
        let ids = Set(snapshot.rows.values.map(\.msgId))
        var openings = Set<String>()
        var entries: [(Int?, TranscriptEntry)] = []
        for index in snapshot.rows.keys.sorted() {
            guard let row = snapshot.rows[index] else { continue }
            if let opening = snapshot.turnOpenings[index], !ids.contains(opening.msgId), openings.insert(opening.msgId).inserted {
                entries.append((nil, .init(id: opening.msgId, kind: opening.kind, payload: opening.payload,
                                           createdAt: opening.createdAt, markdown: markdown, diffs: diffs)))
            }
            entries.append((index, .init(id: row.msgId, kind: row.kind, payload: row.payload, createdAt: row.createdAt,
                                         markdown: markdown, diffs: diffs)))
        }
        // A thought without the provider's own figure lasted until the agent's next step in the same turn: "Thought
        // for 8s". A turn stopped mid-thought has no next step, so it says only "Thinking", never the time until
        // your next message.
        for index in entries.indices where entries[index].1.isThought && entries[index].1.duration == nil {
            let thought = entries[index].1
            guard let start = thought.createdAt,
                  let next = entries[(index + 1)...].prefix(while: { !$0.1.isUser })
                      .first(where: { $0.1.parent == thought.parent })?.1.createdAt,
                  next > start else { continue }
            entries[index].1.duration = next - start
        }
        struct MergeSlot: Hashable { let parent: String?; let key: String }
        var latest: [MergeSlot: String] = [:]
        for (_, entry) in entries {
            if let key = entry.tool?.mergeKey { latest[.init(parent: entry.parent, key: key)] = entry.id }
        }
        var previousTool: Int?
        // Every row outside a subagent, in order, before repeated edits fold into one card: a turn's footer counts
        // each edit it made, even when a later edit to the same file shows as the card.
        var unfolded: [TranscriptEntry] = []
        for (index, entry) in entries {
            guard entry.content != .hidden else { continue }
            presented.append(entry)
            if entry.parent == nil { unfolded.append(entry) }
            if let key = entry.tool?.mergeKey, let winner = latest[.init(parent: entry.parent, key: key)], winner != entry.id {
                predecessors[winner, default: []].append(entry)
            } else if let parent = entry.parent {
                children[parent, default: []].append(entry)
            } else {
                if entry.tool != nil, let index, previousTool == index - 1 {
                    groups[groups.count - 1].entries.append(entry)
                } else {
                    groups.append(.init(id: entry.id, entries: [entry]))
                }
                previousTool = entry.tool != nil ? index : nil
            }
        }
        footers = Self.footers(unfolded)
        parkedPlan = Self.parkedPlan(groups.flatMap(\.entries))
        asksQuestion = Self.asksQuestion(groups.flatMap(\.entries))
        planModeStarts = Self.planModeStarts(groups)
    }

    /// The groups a "Plan mode" divider sits above, as on the Chat board: the agent's first step in each turn that
    /// ended in a plan. Plan mode itself isn't written into the transcript, but only a turn in Plan mode ends in one.
    private(set) var planModeStarts: Set<String> = []

    nonisolated static func planModeStarts(_ groups: [TranscriptGroup]) -> Set<String> {
        var starts: Set<String> = []
        var turnStart: String?
        var marked = false
        for group in groups {
            if group.entries.contains(where: \.isUser) {
                turnStart = nil
                marked = false
                continue
            }
            if turnStart == nil { turnStart = group.id }
            if !marked, group.entries.contains(where: { if case .plan = $0.content { true } else { false } }),
               let turnStart {
                starts.insert(turnStart)
                marked = true
            }
        }
        return starts
    }

    /// The chat's newest row is a question from the agent: open the live connection to answer it.
    private(set) var asksQuestion = false

    nonisolated static func asksQuestion(_ entries: [TranscriptEntry]) -> Bool {
        for entry in entries.reversed() {
            switch entry.content {
            case .question: return true
            case .hidden, .unsupported, .thinking: continue
            default: return false
            }
        }
        return false
    }

    /// The plan the phone can answer: the newest set-aside plan with no message from you after it, as the Mac reads it.
    private(set) var parkedPlan: String?

    nonisolated static func parkedPlan(_ entries: [TranscriptEntry]) -> String? {
        for entry in entries.reversed() {
            switch entry.content {
            case .user: return nil
            case .plan(let plan) where plan.pending && plan.reviewID.map(isReviewID) == true: return entry.id
            default: continue
            }
        }
        return nil
    }

    private nonisolated static func isReviewID(_ id: String) -> Bool { id.utf8.count == 36 && UUID(uuidString: id) != nil }

    /// A footer under the last answer of each turn, keyed by that answer's entry.
    private(set) var footers: [String: TurnFooter] = [:]

    /// Turns start at each message from you; a turn's footer sits under its last answer, with the time from your
    /// message to that answer and the tools the agent used on the way.
    nonisolated static func footers(_ entries: [TranscriptEntry]) -> [String: TurnFooter] {
        var turns: [(answer: TranscriptEntry, start: Int?, tools: Int, last: Bool, changes: [TurnChange])] = []
        var start: Int?
        var tools = 0
        var changes: [TurnChange] = []
        var answer: TranscriptEntry?
        for entry in entries {
            switch entry.content {
            case .user:
                if let answer { turns.append((answer, start, tools, false, changes)) }
                start = entry.createdAt
                tools = 0
                changes = []
                answer = nil
            case .tool(let tool):
                tools += 1
                let face = tool.face
                if face.activity == .edited, !face.failed, face.targetIsFile, let file = face.target {
                    let deleted = tool.kind == "delete"
                    // Files are told apart by their full path; the name is only what the row shows.
                    let path = face.path ?? file
                    if let index = changes.firstIndex(where: { $0.path == path }) {
                        changes[index].added += face.added ?? 0
                        changes[index].removed += face.removed ?? 0
                        changes[index].deleted = deleted
                    } else {
                        changes.append(TurnChange(path: path, file: file, added: face.added ?? 0, removed: face.removed ?? 0,
                                                  deleted: deleted))
                    }
                }
            case .assistant: answer = entry
            default: break
            }
        }
        if let answer { turns.append((answer, start, tools, true, changes)) }
        var result: [String: TurnFooter] = [:]
        for turn in turns {
            guard case .assistant(let text, _) = turn.answer.content else { continue }
            var parts: [String] = []
            if let start = turn.start, let end = turn.answer.createdAt, let duration = workedDuration(milliseconds: end - start) {
                parts.append(String(localized: "Worked for \(duration)"))
            }
            if turn.tools > 0 {
                parts.append(turn.tools == 1 ? String(localized: "1 tool") : String(localized: "\(turn.tools) tools"))
            }
            result[turn.answer.id] = TurnFooter(markdown: text.full, summary: parts.isEmpty ? nil : parts.joined(separator: " · "),
                                                isLast: turn.last, changes: turn.changes)
        }
        return result
    }
}

/// What a finished turn ends with: copy and share for its answer, and how long it took.
nonisolated struct TurnFooter: Equatable, Sendable {
    let markdown: String
    let summary: String?
    /// The newest turn on the page, with no message from you after it: it may still be running.
    let isLast: Bool
    /// The files the turn edited, in the order it first touched them.
    var changes: [TurnChange] = []
}

/// One file a turn changed, with its lines added and removed over every edit.
nonisolated struct TurnChange: Equatable, Sendable {
    /// The full path, which tells two files with one name apart.
    let path: String
    /// The file's name, as the row shows it.
    let file: String
    var added: Int
    var removed: Int
    var deleted: Bool
}

/// Markdown as the reader sees it: emphasis, links and code marks dropped, line breaks kept.
nonisolated func plainText(markdown: String) -> String {
    let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace,
                                                          failurePolicy: .returnPartiallyParsedIfPossible)
    guard let parsed = try? AttributedString(markdown: markdown, options: options) else { return markdown }
    return String(parsed.characters)
}

/// The words of a chat's start marker, from its summary: the Mac writes `createdAt` in milliseconds, with the agent and
/// model the session started with.
nonisolated enum SessionStartText {
    static func started(_ fields: [String: CloudJSONValue]) -> Date? {
        let milliseconds: Double? = switch fields["createdAt"] {
        case .integer(let value): Double(value)
        case .number(let value): value
        default: nil
        }
        if let milliseconds, milliseconds > 0 { return Date(timeIntervalSince1970: milliseconds / 1000) }
        guard case .string(let text) = fields["createdAt"] else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(text))
            ?? (try? Date.ISO8601FormatStyle().parse(text))
    }

    /// "In the cloud · Claude Code · Opus 5.5", as on the Send board: the phone only opens cloud workspaces. The agent
    /// goes by its full name and the model by the workspace's own label without the agent's name; a model the workspace
    /// doesn't list is read from its id, never shown raw.
    static func place(_ fields: [String: CloudJSONValue], options: CloudAgentOptions?) -> String {
        func text(_ key: String) -> String? {
            guard case .string(let value) = fields[key], !value.isEmpty else { return nil }
            return value
        }
        let id = text("agentId")
        let agent = id.flatMap { options?.agent($0) }
        let short = agent?.name ?? text("agentName")
        let name = id.map { AgentNames.product(agentID: $0, name: short ?? $0) } ?? short
        // "claude-opus-5-5[1m]" is "claude-opus-5-5" with a larger context: the same model to the reader.
        func base(_ id: String) -> Substring { id.prefix { $0 != "[" } }
        let model = text("model").map { id in
            agent?.models.first { base($0.id) == base(id) }.map { AgentNames.model($0.label, agentName: agent?.name ?? "") }
                ?? AgentNames.model(id: id)
        }
        return ([String(localized: "In the cloud")] + [name, model].compactMap { $0 }).joined(separator: " · ")
    }
}
