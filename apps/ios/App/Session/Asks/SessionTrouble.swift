import Foundation
import ZerosCore

/// What went wrong in a session, for the card above the message field. It is worked out of what the phone already has:
/// the chat's own rows and how the last turn ended.
nonisolated struct SessionTrouble: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        /// The turn ended with an error that names no reason you can act on.
        case stopped
        case expired
        /// `until`: when the provider takes messages again, if it said so.
        case limit(until: Date?)
        case signedOut(agent: String)
        case creatorLogin(agent: String)
        case missingCreator
        case planUsage(percent: Int, weekly: Bool)
        case modelUnavailable(String)
        case tooLong
        /// The agent tried to shorten the chat and couldn't.
        case noRoom
        /// The answer reached its greatest length, or the budget of one turn.
        case cutOff
        case asleep
        case silent
        /// A connected tool by its id, and its name if the agent's note gives one.
        case toolSignIn(server: String, name: String?)
        case workLost
        /// The iPhone couldn't keep your message. No chat can tell this: the screen makes this one itself.
        case notSaved
    }

    /// The same for as long as it is the same trouble, so that one you put away stays away.
    let id: String
    let kind: Kind
    var creator: String?
    var canCompact = true
    /// The model that can't run now.
    var missingModel: String? { if case .modelUnavailable(let name) = kind { name } else { nil } }

    /// The one thing the card says now. Everything about a turn goes by what came after your newest message, so the card
    /// leaves with the next one; lost work stays until you say that you saw it.
    ///
    /// `busy`: a turn runs, or a message of yours is on its way. `agent`: the name of the chat's agent, for a turn that
    /// doesn't say which one ran. `model`: the name for a model's id, or for the chosen model when the turn has none.
    /// `closed`: the ids of those put away. `movedOn`: your next message is on this phone already.
    static func current(in snapshot: TranscriptSnapshot?, lastEnd: ChatSendQueue.TurnEnd?, busy: Bool, agent: String,
                        model: (String?) -> String, lostWork: CloudWorkspaceLostWork? = nil,
                        closed: Set<String> = [], movedOn: Bool = false) -> SessionTrouble? {
        let turn = snapshot.flatMap(SessionTroubleTurn.init)
        var found: [SessionTrouble] = []
        if !busy, !movedOn {
            let end = lastEnd.flatMap { Self.isNewest($0, turn, in: snapshot) ? $0 : nil }
            // A message that never reached the chat is newer than the turn that stands last in it.
            let ended = end.map { turn?.contains($0.id) == true } ?? true ? turn : nil
            var kinds = ended?.troubles(agent: agent, model: model) ?? []
            // The server's word is of the error; only the chat tells that the agent went on after it.
            if let end, end.kind != .failed || ended?.wentOn != true { kinds.append(Self.kind(of: end)) }
            if let kind = kinds.min(by: { $0.rank < $1.rank }), let id = ended?.id ?? end?.id {
                found.append(SessionTrouble(id: "turn-\(id)", kind: kind))
            }
        }
        if let lostWork { found.append(SessionTrouble(id: "work-\(lostWork.stoppedAt)", kind: .workLost)) }
        found += turn?.toolSignIns(busy: busy) ?? []
        return found.first { !closed.contains($0.id) }
    }

    /// A failure receipt can arrive before the worker's steps reach history. Check the same live rows the chat
    /// shows, then catch up or page back as needed. An incomplete turn can't tell us that no work was done.
    @MainActor func again(in store: ChatStore, chat: SessionChat?, always: Bool) async throws
        -> (id: String, words: String?, attachments: [PromptAttachment], continuing: Bool) {
        let anchor = String(id.dropFirst("turn-".count))
        let end = store.sender.queue.lastEnd
        let saved = end?.body != nil
        if always && saved { return (anchor, nil, [], true) }
        var refreshed = false
        while true {
            try Task.checkCancellation()
            let read = store.transcript.value?.read
            let history = read?.snapshot ?? TranscriptSnapshot(revision: 0, messageCount: 0, rows: [:], historyState: nil)
            let turn = SessionTroubleTurn(history)
            let live = chat.flatMap { chat in
                chat.newest.window == nil ? nil : SessionTroubleTurn(chat.newest.over(history))
            }
            let matching = [turn, live].compactMap { $0 }.filter { $0.contains(anchor) }
            let continuing = always || matching.contains(where: \.worked)
            // A worker restart can leave the opening without a summary. After a fresh read, the interruption
            // receipt confirms how this turn ended, and the saved request supplies its contents.
            if refreshed, saved, end?.kind == .interrupted, end?.id == anchor,
               turn?.hasOpeningRow == true, turn?.id == anchor {
                return (anchor, nil, [], continuing)
            }
            if let source = matching.first(where: { $0.words != nil }), let opening = source.id,
               continuing || matching.contains(where: \.complete) {
                return (opening, source.words, saved ? [] : try source.attachments(), continuing)
            }
            if let turn, turn.contains(anchor), !turn.hasOpeningRow, read?.nextRangeRequest != nil {
                await store.open(older: true)
                guard let next = store.transcript.value?.read.snapshot, next.rows.count > history.rows.count
                else { throw SendError.empty }
            } else if !refreshed {
                let reads = store.transcript.ended
                // A read already in flight can predate the interruption and omit the agent's last step.
                await store.open(fresh: true)
                guard store.transcript.ended > reads, !store.transcript.failed, !store.requestedOlder
                else { throw SendError.empty }
                refreshed = true
            } else {
                throw SendError.empty
            }
        }
    }

    /// Since when the agent tries by itself to get its connection back, while that is the last thing it told.
    static func reconnecting(in snapshot: TranscriptSnapshot?, busy: Bool) -> Date? {
        guard busy, let turn = snapshot.flatMap(SessionTroubleTurn.init) else { return nil }
        return turn.reconnectingSince
    }

    /// Whether the end this phone read is of your newest message. One from another device since then makes it old; for one
    /// that has no row in the chat only the time tells.
    private static func isNewest(_ end: ChatSendQueue.TurnEnd, _ turn: SessionTroubleTurn?,
                                 in snapshot: TranscriptSnapshot?) -> Bool {
        guard let turn, !turn.contains(end.id) else { return true }
        if snapshot?.rows.values.contains(where: { $0.msgId == end.id }) == true { return false }
        return turn.openedAt.map { $0 <= end.at } ?? true
    }

    private static func kind(of end: ChatSendQueue.TurnEnd) -> Kind {
        switch end.kind {
        case .workspaceAsleep: .asleep
        case .workspaceSilent: .silent
        case .failed, .interrupted: .stopped
        }
    }
}

private nonisolated extension SessionTrouble.Kind {
    /// When a turn left several, the one that says most about why comes first.
    var rank: Int {
        switch self {
        case .expired, .signedOut, .creatorLogin, .missingCreator: 0
        case .limit: 1
        case .modelUnavailable: 2
        case .noRoom: 3
        case .tooLong: 4
        case .cutOff: 5
        case .asleep, .silent: 6
        case .stopped, .toolSignIn, .workLost, .notSaved, .planUsage: 7
        }
    }
}

/// The turn your newest message began: that message, and every row after it.
nonisolated struct SessionTroubleTurn {
    private typealias Fields = [String: CloudJSONValue]

    private struct Row {
        let id: String
        let kind: String
        let payload: String
        let createdAt: Int
        let full: Bool

        /// Read only where it is needed: a tool's row can hold a whole file.
        var fields: Fields { (try? JSONDecoder().decode(Fields.self, from: Data(payload.utf8))) ?? [:] }
    }

    private let opening: Row?
    let hasOpeningRow: Bool
    /// In the order of the chat.
    private let rows: [Row]
    private let summary: Fields

    /// Nil for a chat with nothing in it.
    init?(_ snapshot: TranscriptSnapshot) {
        var opening: Row?, context: Row?, later: [Row] = []
        for index in snapshot.rows.keys.sorted(by: >) {
            guard let stored = snapshot.rows[index] else { continue }
            let row = Row(id: stored.msgId, kind: stored.kind, payload: stored.payload, createdAt: stored.createdAt,
                          full: stored.contextFull == true)
            if Self.opensTurn(row) {
                opening = row
                break
            }
            later.append(row)
            // A long turn begins before the first loaded row: its message comes along with that page.
            if context == nil, let first = snapshot.turnOpenings[index] {
                context = Row(id: first.msgId, kind: first.kind, payload: first.payload, createdAt: first.createdAt,
                              full: first.contextFull == true)
            }
        }
        hasOpeningRow = opening != nil
        self.opening = opening ?? context.flatMap { Self.opensTurn($0) ? $0 : nil }
        rows = later.reversed()
        summary = self.opening?.fields["turnSummary"]?.objectValue ?? [:]
        guard self.opening != nil || !rows.isEmpty else { return nil }
    }

    /// Send now joins the running turn, so its message opens none.
    private static func opensTurn(_ row: Row) -> Bool {
        guard row.kind == "text" else { return false }
        let fields = row.fields
        return fields["role"]?.text == "user" && fields["steeredTurnId"]?.text == nil
    }

    var id: String? { opening?.id ?? rows.last?.id }

    /// The worker may have stopped before writing a final summary. Only a receipt can tell why.
    var possiblyInterrupted: String? {
        switch summary["status"]?.text {
        case nil, "running", "cancelled": opening?.id
        default: summary["stopReason"]?.text == "cancelled" ? opening?.id : nil
        }
    }

    var markedFull: Bool {
        return opening?.full == true || rows.contains { row in
            guard row.full, row.kind == "error_notice" else { return false }
            let turn = row.fields["turnFailure"]?.objectValue?["turnId"]?.text
            return opening == nil || turn == nil || turn == opening?.id
        }
    }

    var isLimited: Bool {
        troubles(agent: "", model: { _ in "" }).contains { if case .limit = $0 { true } else { false } }
    }

    /// Only a new manual step in this same turn can confirm a tap on Compact.
    var manualCompact: (id: String, status: String)? {
        for row in rows.reversed() where row.kind == "tool" && row.payload.contains("compaction") {
            let fields = row.fields
            if fields["toolKind"]?.text == "compaction", Self.ownNotice(fields),
               fields["rawInput"]?.objectValue?["trigger"]?.text == "manual", let status = fields["status"]?.text {
                return (row.id, status)
            }
        }
        return nil
    }

    /// The words that were sent; the chat may show others for them.
    var words: String? { opening.flatMap { ($0.fields["retryText"] ?? $0.fields["text"])?.text } }

    /// A page can tell us the opening without including all the work since it.
    var complete: Bool {
        guard hasOpeningRow else { return false }
        if case .failed = failure { return true }
        return summary["status"]?.text == "failed" || summary["stopReason"]?.text != nil
    }

    /// History holds workspace paths, never the bytes of an inline file. Send all the files or none of the request.
    func attachments() throws -> [PromptAttachment] {
        guard let opening else { throw SendError.empty }
        let fields = opening.fields
        guard var files = (fields["attachments"] ?? .array([])).arrayValue else { throw SendError.missingAttachment }
        if files.isEmpty {
            files = fields["segments"]?.arrayValue?.filter { $0.objectValue?["type"]?.text == "attachment" } ?? []
        }
        return try files.enumerated().map { index, value in
            guard let file = value.objectValue, let name = file["name"]?.text, !name.isEmpty,
                  let path = file["diskPath"]?.text, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let type = file["mimeType"]?.text, let kind = file["kind"]?.text.flatMap(CloudPromptAttachmentKind.init(rawValue:))
            else { throw SendError.missingAttachment }
            return PromptAttachment(id: file["attachmentId"]?.text ?? "\(opening.id)-\(index)", name: name,
                                    content: .reference(path: path, absolutePath: path, mimeType: type,
                                                        size: file["size"]?.integer ?? 0, kind: kind))
        }
    }

    var worked: Bool { rows.contains(where: Self.isWork) }

    var openedAt: Date? { opening.map { Self.date($0.createdAt) } }

    func contains(_ id: String) -> Bool { opening?.id == id || rows.contains { $0.id == id } }

    private static func date(_ milliseconds: Int) -> Date { Date(timeIntervalSince1970: Double(milliseconds) / 1000) }

    // MARK: How it ended

    /// Everything the ended turn says went wrong.
    func troubles(agent: String, model: (String?) -> String) -> [SessionTrouble.Kind] {
        let status = summary["status"]?.text, reason = summary["stopReason"]?.text
        // You stopped it, or the server did: then the way the turn ended, which this phone reads apart, says which.
        guard status != "cancelled", reason != "cancelled", !wentOn else { return [] }
        var found: [SessionTrouble.Kind] = []
        if markedFull { found.append(.tooLong) }
        if case .failed(let notice) = failure {
            found.append(kind(of: notice, agent: agent, model: model) ?? .stopped)
        }
        switch reason {
        case "blocking_limit": found.append(.limit(until: nil))
        case "prompt_too_long": found.append(.tooLong)
        case "max_tokens", "budget_exhausted", "max_turn_requests": found.append(.cutOff)
        default: break
        }
        if triedToMakeRoom { found.append(.noRoom) }
        if status == "failed" { found.append(.stopped) }
        // Claude tells of its limit in a note before the turn fails for it. With extra usage the agent goes on after it.
        if found.contains(.stopped), endsAtClaudesLimit { found.append(.limit(until: nil)) }
        return found
    }

    /// Whether shortening the chat failed, and the agent did nothing after it.
    private var triedToMakeRoom: Bool {
        guard let last = rows.lastIndex(where: {
            // Read only when it can be one: a tool's row can hold a whole file.
            $0.kind == "tool" && $0.payload.contains("\"compaction\"") && $0.fields["toolKind"]?.text == "compaction"
        }) else { return false }
        let step = rows[last].fields
        return step["status"]?.text == "failed" && Self.ownNotice(step) && !rows[(last + 1)...].contains(where: Self.isWork)
    }

    /// Whether the agent did nothing any more after Claude's note about its limit.
    private var endsAtClaudesLimit: Bool {
        guard let note = rows.lastIndex(where: {
            $0.kind == "error_notice" && $0.fields["code"]?.text?.hasPrefix("claude-rate-limit:") == true
        }) else { return false }
        return !rows[(note + 1)...].contains(where: Self.isWork)
    }

    private enum Failure {
        case none, recovered
        case failed(Fields)
    }

    /// Whether the agent worked on after the error.
    var wentOn: Bool { if case .recovered = failure { true } else { false } }

    /// The newest error that ended the turn. The agent can have gone on after one, and then nothing is wrong; and in a
    /// turn that was completed only what it left running in the background can still have failed.
    private var failure: Failure {
        let completed = summary["status"]?.text == "completed"
        for (index, row) in rows.enumerated().reversed() where row.kind == "error_notice" {
            let notice = row.fields
            guard Self.ownNotice(notice) else { continue }
            let code = notice["code"]?.text, turn = notice["turnFailure"]?.objectValue?["turnId"]?.text
            // An error that arrived late can be of an earlier turn.
            if let turn, let opening, turn != opening.id { continue }
            if code == "claude-background-recovered" { return .recovered }
            guard notice["severity"]?.text == "error", notice["recoverable"] != .bool(true) else { continue }
            if completed, !row.full, code != "claude-background-failed", code != "claude-background-transport-closed" { return .none }
            return rows[(index + 1)...].contains(where: Self.isWork) ? .recovered : .failed(notice)
        }
        return .none
    }

    /// Nil when the error gives no reason that you can act on.
    private func kind(of notice: Fields, agent: String, model: (String?) -> String) -> SessionTrouble.Kind? {
        let cloud = notice["cloud"]?.objectValue ?? [:]
        // The exact reason first: a workspace without a creator also counts as an account problem in the wider one.
        if cloud["source"]?.text == "provider" && cloud["reason"]?.text == "session-expired"
            || notice["turnFailure"]?.objectValue?["kind"]?.text == "session-expired" { return .expired }
        switch cloud["reason"]?.text ?? notice["failureKind"]?.text ?? notice["turnFailure"]?.objectValue?["kind"]?.text {
        case "creator-required": return .missingCreator
        case "auth-required":
            let id = cloud["provider"]?.text ?? summary["agentId"]?.text
            let product = id.map { AgentNames.product(agentID: $0, name: agent) } ?? agent
            return cloud["loginRequiredFrom"]?.text == "creator" ? .creatorLogin(agent: product) : .signedOut(agent: product)
        case "rate-limited":
            if let reset = notice["limitResetsAt"]?.milliseconds.map(Self.date), reset > Date() {
                return .limit(until: reset)
            }
            let until = (notice["retryAt"] ?? cloud["retryAt"])?.milliseconds.map(Self.date)
            return .limit(until: until)
        case "model-unavailable":
            return .modelUnavailable(model(summary["run"]?.objectValue?["model"]?.text))
        default:
            // Codex's code for it.
            return notice["code"]?.text == "contextWindowExceeded" ? .tooLong : nil
        }
    }

    // MARK: While it runs

    /// The tools that need you to sign in, the newest first.
    func toolSignIns(busy: Bool) -> [SessionTrouble] {
        rows.enumerated().reversed().compactMap { index, row in
            guard row.kind == "error_notice" else { return nil }
            let notice = row.fields, code = notice["code"]?.text
            guard code == "mcp-sign-in-wait" || code == "mcp-tool-call", let cloud = notice["cloud"]?.objectValue,
                  cloud["source"]?.text == "mcp", cloud["reason"]?.text == "sign-in-required",
                  let server = cloud["serverId"]?.text else { return nil }
            let waits = code == "mcp-sign-in-wait"
            // Nothing is written when a wait ends, only that the agent went on or stopped.
            if waits, !busy || rows[(index + 1)...].contains(where: Self.isWork) { return nil }
            // By the tool, not by the note: put away, it stays away in this chat until the agent waits for you.
            return SessionTrouble(id: "tool-\(server)" + (waits ? "-wait" : ""),
                                  kind: .toolSignIn(server: server, name: Self.toolName(notice["message"]?.text ?? "")))
        }
    }

    /// The tool's name stands only in the note's sentence, which the server writes from a fixed form; a tool without a
    /// name gets another sentence.
    private static func toolName(_ message: String) -> String? {
        let form = " needs sign-in. Connect the server to continue."
        guard message.hasSuffix(form), message.count > form.count else { return nil }
        return String(message.dropLast(form.count))
    }

    var reconnectingSince: Date? {
        for row in rows.reversed() {
            let fields = row.fields
            // Neither a hidden row nor a message of yours says that the agent is back.
            if fields["display"] == .string("quiet") || (row.kind == "text" && fields["role"]?.text == "user") { continue }
            guard row.kind == "error_notice", fields["code"]?.text == "api_retry", Self.ownNotice(fields) else { return nil }
            return Self.date(row.createdAt)
        }
        return nil
    }

    // MARK: Rows

    /// Of the agent itself and shown in the chat; a helper's trouble is the helper's.
    private static func ownNotice(_ fields: Fields) -> Bool {
        fields["parentToolId"]?.text == nil && fields["display"] != .string("quiet")
    }

    /// Steps that the app or the worker writes, not the agent.
    private static let bookkeeping: Set<String> = ["model_switch", "mode_switch", "background_task", "compaction", "budget_stop",
                                                   "harness_switch"]

    /// Something the agent itself did, as the Mac tells it: words, a thought or a step it took.
    private static func isWork(_ row: Row) -> Bool {
        guard ["text", "thinking", "tool"].contains(row.kind) else { return false }
        let fields = row.fields
        guard ownNotice(fields) else { return false }
        switch row.kind {
        case "tool":
            let status = fields["status"]?.text, input = fields["rawInput"]
            return (status == "pending" || status == "in_progress" || (input != nil && input != .null))
                && !bookkeeping.contains(fields["toolKind"]?.text ?? "")
        case "text":
            // Claude's own remarks about its account come as words of the agent.
            guard let role = fields["role"]?.text, role != "user", role != "system", fields["retracted"] != .bool(true),
                  fields["wakeupNotice"]?.objectValue == nil,
                  !(fields["messageId"]?.text ?? row.id).hasPrefix("claude-feedback-") else { return false }
            return fields["text"]?.text?.isEmpty == false || fields["redacted"] == .bool(true)
        default: return true
        }
    }
}
