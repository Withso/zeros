import Foundation

/// A whole chat as text to copy or to share, in the words the Mac copies it in
/// (features/agent/transcript-format.ts).
public struct ChatTranscript: Equatable, Sendable {
    /// Full: every message in order. Concise: each prompt with its turn's answer.
    public enum Mode: String, Sendable { case full, concise }

    public let text: String
    /// The messages in it, or the turns when it is concise.
    public let count: Int
    /// The oldest are missing: the chat is too long to copy whole.
    public let isCut: Bool

    static let longestText = 20_000
    static let longestPayload = 2_000
    static let payloadLines = 40
    static let longest = 2_000_000
    static let deepest = 3

    public init(_ chat: WholeChat, mode: Mode, title: String?, folder: String? = nil, at date: Date) {
        self.init(chat.rows, mode: mode, title: title, folder: folder, isCut: chat.isCut, at: date)
    }

    /// `rows`: the chat's messages, oldest first. `isCut`: there were older ones.
    public init(_ rows: [CloudMessageRow], mode: Mode, title: String?, folder: String? = nil, isCut: Bool = false, at date: Date) {
        let quiet = mode == .full
        let (top, children) = Self.visible(rows, quiet: quiet)
        let turns = ChatTranscriptTurn.grouped(top, quiet: quiet)
        let folder = folder.flatMap { $0.isEmpty ? nil : $0 }
        let writer = TranscriptWriter(children: children, root: folder?.transcriptTrimmed)
        let sections = mode == .full ? Self.full(turns, writer) : turns.compactMap { Self.concise($0, writer) }
        let name = title?.transcriptTrimmed ?? ""
        let head = "# \(name.isEmpty ? "Untitled chat" : name)\n\n" +
            ([folder].compactMap { $0 } + ["\(date.ISO8601Format().prefix(16))Z", "\(mode.rawValue) transcript"])
                .joined(separator: " · ") + "\n\n---"
        let assembled = Self.assembled(head, sections)
        // Older ones can be missing for another reason than their length.
        let cut = isCut && !assembled.isCut
        text = cut ? Self.assembled(head + "\n\n_… earlier messages omitted._", sections).text : assembled.text
        count = assembled.count
        self.isCut = cut || assembled.isCut
    }

    private static func visible(_ rows: [CloudMessageRow], quiet: Bool)
        -> (top: [ChatTranscriptMessage], children: [String: [ChatTranscriptMessage]]) {
        var messages = rows.enumerated().compactMap { ChatTranscriptMessage($1, index: $0) }
        if !quiet { messages.removeAll(where: \.isQuiet) }
        messages = ChatTranscriptTurn.withoutAgentTasks(messages).filter { message in
            if message.kind == .text {
                return message["retracted"]?.isTrue != true && message["queued"]?.isTrue != true &&
                    message["resumeBoundary"]?.isTrue != true
            }
            return message.kind != .other && ((quiet && message.isQuiet) || message.isReady)
        }
        let calls = Set(messages.lazy.filter { $0.kind == .tool }.map(\.callID))
        var top: [ChatTranscriptMessage] = []
        var children: [String: [ChatTranscriptMessage]] = [:]
        for message in messages {
            if let parent = message.parent, calls.contains(parent) { children[parent, default: []].append(message) }
            else { top.append(message) }
        }
        return (top, children)
    }

    private static func concise(_ turn: ChatTranscriptTurn, _ writer: TranscriptWriter) -> String? {
        let signIn = turn.asksToSignIn || turn.prompt?["authRecovery"] != nil
        let repeated = turn.repeated?.index
        let answer = ChatTranscriptTurn.answers((signIn ? turn.withoutSignIn : turn.events).filter { $0.index != repeated })
            .filter { !$0.text.transcriptTrimmed.isEmpty }
        let parts = ([turn.prompt].compactMap { $0 } + answer).map { writer.prose($0, depth: 0) }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    private static func full(_ turns: [ChatTranscriptTurn], _ writer: TranscriptWriter) -> [String] {
        let worked = turns.lastIndex { $0.events.contains(where: \.isWork) } ?? -1
        var sections: [String] = []
        var usage: String?
        for (index, turn) in turns.enumerated() {
            let signIn = turn.prompt != nil && (turn.asksToSignIn || turn.prompt?["authRecovery"] != nil)
            let failure = turn.failure
            let repeated = turn.repeated?.index
            let own = signIn ? Set(turn.withoutSignIn.map(\.index)) : nil
            if let prompt = turn.prompt { sections.append(writer.prose(prompt, depth: 0)) }
            if index == 0 || ChatTranscriptTurn.isLast(index - 1, in: turns) { usage = nil }
            for event in turn.events {
                if event.index == repeated {
                    sections.append("### Provider notice\n\n" + TranscriptWriter.clipped(ProviderText.withoutSecrets(event.text)))
                } else if event.isQuiet {
                    sections.append(writer.quiet(event, depth: 0))
                } else if let own, !own.contains(event.index) {
                    continue
                } else if let words = event.usage {
                    // Said once, until it changes.
                    if words != usage { sections.append("### Warning\n\n" + words) }
                    usage = words
                } else if !(turn.turnID.map { event.isFailure(of: $0) } ?? false) {
                    sections.append(writer.section(event, depth: 0))
                }
            }
            if ChatTranscriptTurn.isLast(index, in: turns), let failure, !turn.recovered {
                sections.append(writer.failure(failure))
            } else if signIn {
                sections.append("## System\n\n" + (worked > index ? "Signed in" : "Sign-in required"))
            }
        }
        return sections.filter { !$0.isEmpty }
    }

    /// Filled from the newest back: what has to go is the start of the chat, and the text says so there.
    private static func assembled(_ head: String, _ sections: [String]) -> (text: String, count: Int, isCut: Bool) {
        var kept: [String] = []
        var total = head.utf16.count
        for section in sections.reversed() {
            let size = section.utf16.count
            if total + size + 2 > longest {
                if kept.isEmpty { kept = [section.transcriptPrefix(longest - head.utf16.count - 128) + "\n…"] }
                let gap = "_… earlier messages omitted (transcript too large to copy in full)._"
                return (([head, gap] + kept.reversed()).joined(separator: "\n\n") + "\n", kept.count, true)
            }
            kept.append(section)
            total += size + 2
        }
        return (([head] + kept.reversed()).joined(separator: "\n\n") + "\n", kept.count, false)
    }
}

/// Writes one message as Markdown.
struct TranscriptWriter {
    let children: [String: [ChatTranscriptMessage]]
    let root: String?

    private func heading(_ base: Int, _ depth: Int) -> String { String(repeating: "#", count: min(6, base + depth)) }

    func section(_ message: ChatTranscriptMessage, depth: Int) -> String {
        if message.isQuiet { return quiet(message, depth: depth) }
        switch message.kind {
        case .text: return prose(message, depth: depth)
        case .tool: return message.words == nil ? tool(message, depth: depth) : prose(message, depth: depth)
        case .thinking: return thought(message, depth: depth)
        case .question: return question(message, depth: depth)
        case .notice: return notice(message, depth: depth)
        case .other: return ""
        }
    }

    func prose(_ message: ChatTranscriptMessage, depth: Int) -> String {
        if message.isUser { return user(message, depth: depth) }
        if message["wakeupNotice"] != nil { return "\(heading(2, depth)) Status\n\n" + Self.clipped(message.text) }
        if message.role == "thought" { return thought(message, depth: depth) }
        let body = Self.clipped(message.text.transcriptTrimmedEnd)
        return "\(heading(2, depth)) \(message.role == "system" ? "System" : "Assistant")\n\n" +
            (body.isEmpty ? "_(empty message)_" : body)
    }

    private func thought(_ message: ChatTranscriptMessage, depth: Int) -> String {
        let body = message.isRedacted ? "_(redacted by the model)_" : Self.clipped(message.text.transcriptTrimmedEnd)
        return "\(heading(3, depth)) Thinking\n\n" + (body.isEmpty ? "_(empty)_" : body)
    }

    private func user(_ message: ChatTranscriptMessage, depth: Int) -> String {
        let action = message["autoAction"]?.text.flatMap { $0.isEmpty ? nil : $0 }
        let over = action == "handover-result"
        var head = "\(heading(2, depth)) User"
        if message["localNote"] != nil || over {
            head = "\(heading(2, depth)) Zeros note"
        } else if let from = message["localFrom"] {
            head = "\(heading(2, depth)) Agent message · from \"\(from["title"]?.text ?? "")\" (\(from["link"]?.text ?? ""))"
        } else if let action {
            head += " · sent by Zeros (\(action))"
        }
        let text = (over ? message["retryText"]?.text : nil) ?? message.text
        let body = Self.clipped(text.transcriptTrimmedEnd)
        let files = message["attachments"]?.items ?? []
        let names = files.map { "\($0["name"]?.text ?? "") (\($0["mimeType"]?.text ?? ""))" }.joined(separator: ", ")
        return head + "\n\n" + (body.isEmpty ? "_(empty message)_" : body) +
            (files.isEmpty ? "" : "\n\nAttachments: " + Self.clipped(names))
    }

    private func question(_ message: ChatTranscriptMessage, depth: Int) -> String {
        let lines = (message["questions"]?.items ?? []).map { question in
            let options = question["options"]?.items ?? []
            let picked = (question["answer"]?["selectedOptionIds"]?.items ?? []).compactMap(\.text).map { id in
                options.first { $0["id"]?.text == id }?["label"]?.text ?? id
            }
            let answer = (picked + [question["answer"]?["freeText"]?.text ?? ""]).filter { !$0.isEmpty }
                .joined(separator: ", ")
            let prompt = Self.clipped(question["prompt"]?.text ?? "")
            return answer.isEmpty ? "- \(prompt)" : "- \(prompt) → \(Self.clipped(answer))"
        }
        return "\(heading(3, depth)) Question\n\n" + lines.joined(separator: "\n")
    }

    private func notice(_ message: ChatTranscriptMessage, depth: Int) -> String {
        let verifying = message.code == "model_safety_buffering"
        let readable = verifying ? "Verifying response…" : ProviderText.readable(message.message)
        let words = readable.isEmpty ? "The provider reported an error." : readable
        let warning = message["severity"]?.text == "warning"
        return detailed("\(heading(3, depth)) \(warning ? "Warning" : "Error")\n\n" + Self.clipped(words), words, message)
    }

    /// The error a turn ended with, in the card's words.
    func failure(_ message: ChatTranscriptMessage) -> String {
        let line = ChatTranscriptTurn.line(message.message)
        let words = line.isEmpty ? "The provider could not complete the request." : line
        return detailed("### Error\n\n" + Self.clipped(words), words, message)
    }

    private func detailed(_ section: String, _ words: String, _ message: ChatTranscriptMessage) -> String {
        let raw = ProviderText.withoutSecrets(message.message)
        return raw == words ? section : section + "\n\nProvider detail:\n" + Self.block(raw, clip: Self.clipped)
    }

    func quiet(_ message: ChatTranscriptMessage, depth: Int) -> String {
        let head = "\(heading(3, depth)) Provider notice\n\n"
        switch message.kind {
        case .tool:
            if message["display"]?.text == "quiet", message["nativeToolCallId"] != nil { return tool(message, depth: depth) }
            let detail = [message.title, Self.payload(message.input), Self.payload(message.output)]
                .filter { !$0.isEmpty }.joined(separator: "\n\n")
            return head + Self.block(ProviderText.withoutSecrets(detail), clip: Self.clipped)
        case .notice: return head + Self.clipped(ProviderText.withoutSecrets(message.message))
        default: return head + Self.clipped(ProviderText.withoutSecrets(message.text))
        }
    }

    private func tool(_ message: ChatTranscriptMessage, depth: Int) -> String {
        let title = message.title.isEmpty ? message.toolKind ?? "tool" : message.title
        let checks = Self.waitsForChecks(message)
        let status = checks ? " — checks pending" : message.status == "completed" ? ""
            : " — " + message.status.replacingOccurrences(of: "_", with: " ")
        var out = ["\(heading(3, depth)) Tool · \(relative(title))\(status)"]
        if !Self.repeats(message.input, title) {
            let input = Self.payload(message.input).transcriptTrimmed
            let block = Self.block(input, language: message.input?.members == nil ? "" : "json", clip: Self.clippedPayload)
            if !block.isEmpty { out += ["", "Input:", block] }
        }
        let output = Self.block(Self.output(message), clip: Self.clippedPayload)
        if !output.isEmpty { out += ["", "Output:", output] }
        if checks { out += ["", "Checks are still running."] }
        if let stamp = message.output?["zerosQuestion"], let outcome = stamp["outcome"]?.text,
           ["answered", "declined", "skipped"].contains(outcome) {
            out += ["", "Question \(outcome)."]
            out += (stamp["answers"]?.items ?? []).map {
                "- \(Self.clipped($0["prompt"]?.text ?? "")) → \(Self.clipped($0["value"]?.text ?? ""))"
            }
        }
        let below = children[message.callID] ?? []
        if !below.isEmpty, depth >= ChatTranscript.deepest {
            out += ["", "_(\(below.count) nested sub-agent messages omitted)_"]
        } else {
            let nested = below.map { section($0, depth: depth + 1) }.filter { !$0.isEmpty }.joined(separator: "\n\n")
            if !nested.isEmpty {
                out += ["", "Sub-agent:", "", nested.transcriptLines.map { $0.isEmpty ? ">" : "> \($0)" }.joined(separator: "\n")]
            }
        }
        return out.joined(separator: "\n")
    }

    /// The chat's own folder is the same on every line, so it goes.
    private func relative(_ title: String) -> String {
        guard var root, !root.isEmpty else { return title }
        if root.hasSuffix("/") { root.removeLast() }
        guard !root.isEmpty else { return title }
        return title.replacingOccurrences(of: root + "/", with: "").replacingOccurrences(of: root, with: ".")
    }

    /// The input only says again what the title says.
    private static func repeats(_ input: TranscriptJSON?, _ title: String) -> Bool {
        guard let members = input?.members, !members.isEmpty else { return false }
        return members.allSatisfy { member in
            guard let text = member.value.text else { return false }
            return text.utf16.count >= 8 && title.contains(text)
        }
    }

    /// `gh pr checks` ends with 8 while the checks run.
    private static func waitsForChecks(_ message: ChatTranscriptMessage) -> Bool {
        guard message.toolKind == "execute", ["completed", "failed"].contains(message.status), !message.unreported,
              let command = (message.input?["command"] ?? message.input?["cmd"])?.text,
              command.hasPrefix("gh pr checks"), !command.contains(where: { ";&|<>$`\n".contains($0) }) else { return false }
        return message.output?["exitCode"] == .number("8") && message.output?["error"] == nil
    }
}

// What a tool was given and what it gave back.
private extension TranscriptWriter {
    static func payload(_ value: TranscriptJSON?) -> String {
        switch value {
        case nil, .null: return ""
        case .string(let text): return text
        case .number(let text): return text
        case .bool(let value): return value ? "true" : "false"
        case .array(let items):
            return items.compactMap { item -> String? in
                [item.text, item["text"]?.text, item["output"]?.text].compactMap { $0 }.first { !$0.isEmpty }
            }.joined(separator: "\n")
        case .object(let members):
            guard !members.isEmpty, let text = value?.pretty else { return "" }
            // Never a picture's own bytes.
            let bytes = text.range(of: #""(?:data|blob|base64)"\s*:\s*"[A-Za-z0-9+/=\\]{200,}""#, options: .regularExpression)
            return bytes == nil ? text : "[binary payload omitted]"
        }
    }

    static func output(_ message: ChatTranscriptMessage) -> String {
        let parts = (message["content"]?.items ?? []).compactMap { item -> String? in
            switch item["type"]?.text {
            case "content": item["content"].flatMap(block)
            case "diff": "--- \(item["path"]?.text ?? "")\n\(item["newText"]?.text ?? "")"
            case "text": item["text"]?.text
            default: nil
            }
        }
        var raw = message.output
        if let members = raw?.members { raw = .object(members.filter { $0.key != "zerosQuestion" }) }
        let content = withoutPlumbing(parts.joined(separator: "\n"))
        var output = [content.isEmpty ? withoutPlumbing(payload(raw)) : content]
        for link in (message["resourceLinks"]?.items ?? []).compactMap(block)
        where !parts.contains(link) && !output.contains(link) { output.append(link) }
        return output.filter { !$0.isEmpty }.joined(separator: "\n")
    }

    static func block(_ item: TranscriptJSON) -> String? {
        switch item["type"]?.text {
        case "text": return item["text"]?.text.flatMap { $0.isEmpty ? nil : $0 }
        case "resource_link": return "[\(item["name"]?.text ?? "")](\(item["uri"]?.text ?? ""))"
        case "resource":
            let resource = item["resource"]
            return resource?["text"]?.text ?? "[binary resource \(resource?["uri"]?.text ?? "")]"
        case "image", "audio": return "[\(item["type"]?.text ?? ""): \(item["mimeType"]?.text ?? "")]"
        default: return nil
        }
    }

    /// What the agent's own tools write to the model: reminders, and the receipt of a started sub-agent.
    static func withoutPlumbing(_ text: String) -> String {
        var text = text
        if text.contains("<system-reminder>") {
            text = text.replacingOccurrences(of: #"<system-reminder>[\s\S]*?(?:</system-reminder>|$(?![\s\S]))"#, with: "",
                                             options: .regularExpression)
        }
        let noise = ["Async agent launched successfully", "agentId:", "output_file:",
                     "The agent is working in the background", "Do not duplicate this agent's work",
                     "Do NOT Read or tail this file"]
        let lines = text.transcriptLines
        let kept = lines.filter { line in !noise.contains(where: line.hasPrefix) }
        return (kept.count == lines.count ? text : kept.joined(separator: "\n")).transcriptTrimmed
    }

    static func block(_ body: String, language: String = "", clip: (String) -> String) -> String {
        let body = clip(body).transcriptTrimmedEnd
        guard !body.isEmpty else { return "" }
        var longest = 0, run = 0
        for byte in body.utf8 {
            run = byte == UInt8(ascii: "`") ? run + 1 : 0
            longest = max(longest, run)
        }
        let fence = String(repeating: "`", count: max(3, longest + 1))
        return "\(fence)\(language)\n\(body)\n\(fence)"
    }

    static func clippedPayload(_ text: String) -> String {
        let lines = text.transcriptLines
        let size = text.utf16.count
        guard lines.count > ChatTranscript.payloadLines || size > ChatTranscript.longestPayload else { return text }
        var kept: [String] = []
        var used = 0
        var inside = false
        for line in lines.prefix(ChatTranscript.payloadLines) {
            let length = line.utf16.count + 1
            if used + length > ChatTranscript.longestPayload {
                if kept.isEmpty {
                    kept = [line.transcriptPrefix(ChatTranscript.longestPayload)]
                    inside = true
                }
                break
            }
            kept.append(line)
            used += length
        }
        let head = kept.joined(separator: "\n")
        let missing = inside ? "\(size - head.utf16.count) more characters" : "\(lines.count - kept.count) more lines"
        return "\(head)\n… (\(missing))"
    }
}

extension TranscriptWriter {
    static func clipped(_ text: String) -> String {
        let size = text.utf16.count
        guard size > ChatTranscript.longestText else { return text }
        let head = text.transcriptPrefix(ChatTranscript.longestText)
        return "\(head)\n… (\(size - head.utf16.count) more characters)"
    }
}

extension String {
    /// The first `count` UTF-16 units, never half a character.
    func transcriptPrefix(_ count: Int) -> String {
        let units = utf16
        guard let end = units.index(units.startIndex, offsetBy: max(0, count), limitedBy: units.endIndex) else { return self }
        return String(self[..<(end.samePosition(in: unicodeScalars) ?? units.index(before: end))])
    }
}
