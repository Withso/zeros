import Foundation
import Testing
import ZerosCore
@testable import Zeros

/// What the card above the message field says went wrong, from the rows a chat holds and the way its last turn ended.
@MainActor struct SessionTroubleTests {
    /// Thursday, December 24, 2026, 2:00 PM in London. Each row of a chat comes one second after the one before it.
    private static let start = 1_798_120_800_000
    private static let now = Date(timeIntervalSince1970: 1_798_120_860)
    private static let london: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/London")!
        calendar.locale = Locale(identifier: "en_US")
        return calendar
    }()
    private static let server = "88888888-8888-4888-8888-888888888888"

    private typealias Row = (kind: String, payload: String)

    /// The rows get the ids "m0", "m1" and so on.
    private func chat(_ rows: Row..., from first: Int = 0, openings: [Int: CloudMessageRow] = [:],
                      full: Int? = nil) throws -> TranscriptSnapshot {
        let stored = try rows.enumerated().map { index, row in
            try decode(CloudIndexedMessage.self, [
                "index": .integer(Int64(first + index)), "msgId": .string("m\(first + index)"), "kind": .string(row.kind),
                "payload": .string(row.payload), "createdAt": .integer(Int64(Self.start + (first + index) * 1000)),
                "contextFull": full == index ? .bool(true) : .null,
            ])
        }
        return TranscriptSnapshot(revision: 1, messageCount: first + rows.count,
                                  rows: Dictionary(uniqueKeysWithValues: stored.map { ($0.index, $0) }), historyState: nil,
                                  turnOpenings: openings)
    }

    private func decode<T: Decodable>(_ type: T.Type, _ fields: [String: CloudJSONValue]) throws -> T {
        try JSONDecoder().decode(type, from: JSONEncoder().encode(CloudJSONValue.object(fields)))
    }

    /// Your message, with what its turn came to.
    private func asked(_ status: String = "running", _ stopReason: String? = nil, agent: String = "claude",
                       model: String = "claude-opus-5-6") -> Row {
        let reason = stopReason.map { #","stopReason":"\#($0)""# } ?? ""
        return ("text", """
        {"kind":"text","role":"user","text":"Fix the login page","turnSummary":{"agentId":"\(agent)",
         "status":"\(status)"\(reason),"startedAt":\(Self.start),"run":{"model":"\(model)","effort":"high"}}}
        """)
    }

    private let answer: Row = ("text", #"{"kind":"text","role":"agent","text":"I’ll look at the login page first."}"#)
    private let step: Row = ("tool", """
    {"kind":"tool","toolKind":"read","title":"Read","status":"completed","rawInput":{"path":"a.ts"}}
    """)

    /// An error that ended the turn, as the worker writes it.
    private func failed(_ kind: String, turn: String = "m0", _ more: String = "") -> Row {
        ("error_notice", """
        {"kind":"error_notice","severity":"error","message":"The agent could not complete this request.","recoverable":false,
         "turnFailure":{"turnId":"\(turn)","kind":"\(kind)"}\(more.isEmpty ? "" : "," + more)}
        """)
    }

    private func note(_ code: String, _ message: String, _ more: String = "") -> Row {
        ("error_notice", """
        {"kind":"error_notice","severity":"warning","code":"\(code)","message":"\(message)",
         "recoverable":true\(more.isEmpty ? "" : "," + more)}
        """)
    }

    private func signIn(_ code: String, _ message: String = "Linear needs sign-in. Connect the server to continue.") -> Row {
        note(code, message, #""cloud":{"source":"mcp","reason":"sign-in-required","serverId":"\#(Self.server)"}"#)
    }

    private func end(_ kind: String, of id: String = "m0", after seconds: Int = 30) throws -> ChatSendQueue.TurnEnd {
        let at = Date(timeIntervalSince1970: Double(Self.start) / 1000 + Double(seconds))
        return try decode(ChatSendQueue.TurnEnd.self, [
            "id": .string(id), "text": .string("Fix the login page"), "attachments": .array([]), "kind": .string(kind),
            "at": .number(at.timeIntervalSinceReferenceDate),
        ])
    }

    private func trouble(_ snapshot: TranscriptSnapshot?, _ end: ChatSendQueue.TurnEnd? = nil, busy: Bool = false,
                         lostWork: CloudWorkspaceLostWork? = nil, closed: Set<String> = []) -> SessionTrouble? {
        SessionTrouble.current(in: snapshot, lastEnd: end, busy: busy, agent: "Claude Code",
                               model: { $0.map(AgentNames.model(id:)) ?? "Sonnet 5" }, lostWork: lostWork, closed: closed)
    }

    private func detail(_ trouble: SessionTrouble?) -> String? {
        // Between the time and its AM or PM stands a narrow space.
        trouble?.detail(now: Self.now, calendar: Self.london)?.replacingOccurrences(of: "\u{202F}", with: " ")
    }

    // MARK: 116, the agent stopped

    @Test func onlyAnUnrecoveredExpiredTurnOffersANewChat() throws {
        let expired = failed("session-expired")
        let found = try trouble(chat(asked("failed"), answer, expired))
        #expect(found?.title == "This chat can’t go on")
        #expect(found?.action(now: Self.now)?.title == "New chat")
        #expect(detail(found) == nil)
        #expect(try trouble(chat(asked("completed"), expired, answer)) == nil)
        #expect(try trouble(chat(asked("failed"), failed("session-expired", turn: "other")))?.kind == .stopped)
        #expect(try trouble(chat(asked("failed"), note("session-expired", "Unavailable")))?.kind == .stopped)
    }

    @Test func anErrorWithoutAReasonSaysOnlyThatTheAgentStopped() throws {
        let found = try trouble(chat(asked("failed", "error"), answer, failed("protocol-error")))
        #expect(found == SessionTrouble(id: "turn-m0", kind: .stopped))
        #expect(found?.title == "The agent stopped" && detail(found) == "Something went wrong")
        #expect(found?.action(now: Self.now) == .tryAgain && found?.isHint == false)
        #expect(SessionTrouble.Action.tryAgain.title == "Try again")
        // Without the error's row the turn itself says it, and without that the way this phone read its end.
        #expect(try trouble(chat(asked("failed", "error"), answer))?.kind == .stopped)
        #expect(try trouble(chat(asked(), answer), end("failed"))?.kind == .stopped)
        #expect(try trouble(chat(asked(), answer), end("interrupted"))?.kind == .stopped)
    }

    @Test func aMessageThatNeverReachedTheChatSaysNothingOfTheTurnBeforeIt() throws {
        let before = try chat(asked("failed", "prompt_too_long"), answer)
        let unsent = try trouble(before, end("failed", of: "sent-later"))
        #expect(unsent == SessionTrouble(id: "turn-sent-later", kind: .stopped))
        #expect(try trouble(nil, end("failed", of: "first"))?.kind == .stopped)
    }

    @Test func aTurnThatWentWellOrThatYouStoppedLeavesNoCard() throws {
        #expect(try trouble(chat(asked("completed", "end_turn"), answer)) == nil)
        #expect(try trouble(chat(asked("cancelled", "cancelled"), answer, failed("protocol-error"))) == nil)
        #expect(try trouble(chat()) == nil)
        #expect(trouble(nil) == nil)
    }

    @Test func anErrorTheAgentWentOnAfterIsNone() throws {
        let wentOn = try chat(asked("failed", "error"), failed("protocol-error"), answer, step)
        #expect(trouble(wentOn) == nil)
        #expect(try trouble(wentOn, end("failed")) == nil)
        #expect(try trouble(wentOn, end("workspaceAsleep"))?.kind == .asleep)
        #expect(try trouble(chat(asked("completed", "end_turn"), answer, failed("protocol-error"))) == nil)
        // What it left running in the background can still fail after a completed turn.
        let background = failed("protocol-error", #""code":"claude-background-failed""#)
        #expect(try trouble(chat(asked("completed", "end_turn"), answer, background))?.kind == .stopped)
        let back = note("claude-background-recovered", "Claude is back.")
        #expect(try trouble(chat(asked("completed", "end_turn"), answer, background, back)) == nil)
    }

    @Test func aHelpersErrorAndOneOfAnEarlierTurnAreNotThisTurns() throws {
        let helper = failed("rate-limited", #""parentToolId":"tool-1""#), late = failed("rate-limited", turn: "earlier")
        #expect(try trouble(chat(asked("completed", "end_turn"), answer, helper)) == nil)
        #expect(try trouble(chat(asked("failed", "error"), answer, helper, late))?.kind == .stopped)
    }

    // MARK: When the card leaves

    @Test func theCardLeavesWithYourNextMessage() throws {
        let failure = failed("rate-limited")
        #expect(try trouble(chat(asked("failed", "error"), failure))?.kind == .limit(until: nil))
        #expect(try trouble(chat(asked("failed", "error"), failure), busy: true) == nil)
        #expect(try trouble(chat(asked("failed", "error"), failure, asked())) == nil)
        // One from another device makes the end this phone read old, in the chat or before its message was loaded.
        #expect(try trouble(chat(asked("failed", "error"), failure, asked()), end("failed")) == nil)
        #expect(try trouble(chat(asked(), from: 40), end("failed", after: 2)) == nil)
    }

    @Test func aMessageSentIntoTheRunningTurnBelongsToIt() throws {
        let steered: Row = ("text", #"{"kind":"text","role":"user","text":"Use the new form","steeredTurnId":"m0"}"#)
        let found = try trouble(chat(asked("failed", "error"), answer, steered, failed("rate-limited")))
        #expect(found == SessionTrouble(id: "turn-m0", kind: .limit(until: nil)))
    }

    @Test func aLongTurnIsReadFromTheMessageThatComesWithItsPage() throws {
        let message = asked("failed", "prompt_too_long")
        let opening = try decode(CloudMessageRow.self, [
            "msgId": .string("m0"), "kind": .string(message.kind), "payload": .string(message.payload),
            "createdAt": .integer(Int64(Self.start)),
        ])
        let found = try trouble(chat(answer, step, from: 200, openings: [200: opening]))
        #expect(found == SessionTrouble(id: "turn-m0", kind: .tooLong))
    }

    // MARK: 117, the usage limit

    @Test func theProvidersResetTakesPrecedenceOverAnEarlierRetry() throws {
        let now = Int(Date().timeIntervalSince1970) * 1000
        let reset = now + 3_600_000, retry = now + 60_000
        for (fields, expected) in [
            (#""limitResetsAt":\#(reset)"#, reset),
            (#""limitResetsAt":\#(reset),"retryAt":\#(retry)"#, reset),
            (#""limitResetsAt":\#(now - 1),"retryAt":\#(retry)"#, retry),
        ] {
            let card = try trouble(chat(asked("failed"), failed("rate-limited", fields)))
            #expect(card?.action(now: Date()) == .continueThen(Date(timeIntervalSince1970: Double(expected) / 1000)))
        }
    }

    @Test func aLimitSaysWhenItWorksAgainAndOffersToContinueThen() throws {
        let today = Self.start + 2 * 3_600_000, until = Date(timeIntervalSince1970: Double(today) / 1000)
        let found = try trouble(chat(asked("failed", "error"), failed("rate-limited", #""retryAt":\#(today)"#)))
        #expect(found?.title == "Usage limit reached" && detail(found) == "Works again at 4:00 PM")
        #expect(found?.action(now: Self.now) == .continueThen(until))
        #expect(SessionTrouble.Action.continueThen(until).title == "Continue then")
        // The cloud's reason carries the time too.
        let cloud = failed("rate-limited", """
        "cloud":{"source":"provider","reason":"rate-limited","provider":"claude","retryAt":\(today)}
        """)
        #expect(try trouble(chat(asked("failed", "error"), cloud))?.kind == .limit(until: until))
    }

    @Test func aLimitOfAnotherDayNamesTheDay() {
        func words(_ days: Int) -> String? {
            let until = Date(timeIntervalSince1970: Double(Self.start / 1000 + days * 86_400))
            return detail(SessionTrouble(id: "turn-m0", kind: .limit(until: until)))
        }
        #expect(words(1) == "Works again on Friday at 2:00 PM")
        #expect(words(6) == "Works again on Wednesday at 2:00 PM")
        #expect(words(7) == "Works again on December 31 at 2:00 PM")
    }

    @Test func aLimitWithoutATimeOrWithOneThatHasComeOffersToTryAgain() throws {
        for row in [failed("rate-limited"), failed("rate-limited", #""retryAt":\#(Self.start + 10_000)"#)] {
            let found = try trouble(chat(asked("failed", "error"), row))
            #expect(found?.title == "Usage limit reached" && detail(found) == nil && found?.action(now: Self.now) == .tryAgain)
        }
        #expect(try trouble(chat(asked("failed", "blocking_limit"), answer))?.kind == .limit(until: nil))
    }

    @Test func claudesNoteAboutItsLimitExplainsTheTurnThatFailsRightAfterIt() throws {
        let limit = note("claude-rate-limit:five_hour", "Claude usage limit reached."), failure = failed("protocol-error")
        #expect(try trouble(chat(asked("failed", "error"), answer, limit, failure))?.kind == .limit(until: nil))
        // With extra usage the agent goes on, and then something else stopped it.
        #expect(try trouble(chat(asked("failed", "error"), limit, answer, failure))?.kind == .stopped)
        #expect(try trouble(chat(asked("completed", "end_turn"), answer, limit)) == nil)
    }

    // MARK: 119, signed out

    @Test func aSignedOutAgentIsNamedAndSendsYouToTheMac() throws {
        let codex = failed("auth-required", """
        "failureKind":"auth-required","cloud":{"source":"provider","reason":"auth-required","provider":"codex"}
        """)
        let found = try trouble(chat(asked("failed", "error"), codex))
        #expect(found?.title == "Codex is signed out" && detail(found) == "Sign in again in Zeros on your Mac")
        #expect(found?.action(now: Self.now) == nil)
        let cursor = try trouble(chat(asked("failed", "error", agent: "cursor"), failed("auth-required")))
        #expect(cursor?.title == "Cursor is signed out")
        let unnamed: Row = ("text", #"{"kind":"text","role":"user","text":"Hello"}"#)
        #expect(try trouble(chat(unnamed, failed("auth-required")))?.title == "Claude Code is signed out")
    }

    @Test func aWorkspaceWhoseCreatorHasToActIsNotYouSignedOut() throws {
        let none = failed("auth-required", #""cloud":{"source":"provider","reason":"creator-required","provider":"claude"}"#)
        let creators = failed("auth-required", """
        "cloud":{"source":"provider","reason":"auth-required","provider":"claude","loginRequiredFrom":"creator"}
        """)
        #expect(try trouble(chat(asked("failed", "error"), none))?.title == "An admin has to choose a new creator")
        let card = try trouble(chat(asked("failed", "error"), creators))
        #expect(card?.title == "The creator has to connect Claude Code")
        #expect(card?.action(now: Self.now) == nil && detail(card) == nil)
    }

    // MARK: 120, the model

    @Test func aModelThatIsGoneIsTheOneTheTurnRanWith() throws {
        let found = try trouble(chat(asked("failed", "error"), failed("model-unavailable")))
        #expect(found?.title == "Opus 5.6 isn’t available" && detail(found) == nil)
        #expect(found?.action(now: Self.now) == .chooseModel && SessionTrouble.Action.chooseModel.title == "Choose a model")
        let unnamed: Row = ("text", #"{"kind":"text","role":"user","text":"Hello"}"#)
        #expect(try trouble(chat(unnamed, failed("model-unavailable")))?.title == "Sonnet 5 isn’t available")
    }

    // MARK: 121 and 122, too long and cut off

    @Test func theServerMarkOutranksTheRequestCapUntilTheAgentWorksAgain() throws {
        let opening = asked("completed", "max_turn_requests", agent: "cursor")
        let notice = failed("protocol-error", #""code":"context_length_exceeded""#)
        #expect(try trouble(chat(opening, notice, full: 1))?.kind == .tooLong)
        #expect(try trouble(chat(opening, notice, answer, full: 1)) == nil)
        #expect(try trouble(chat(opening, failed("protocol-error", turn: "older"), full: 1))?.kind == .cutOff)
    }

    @Test func aChatThatIsTooLongOffersToCompact() throws {
        let found = try trouble(chat(asked("failed", "prompt_too_long"), answer))
        #expect(found?.title == "This chat is too long" && detail(found) == nil)
        #expect(found?.action(now: Self.now) == .compact && SessionTrouble.Action.compact.title == "Compact")
        // Codex says it with a code, and its turn ends as one that ran too often.
        let codex = failed("protocol-error", #""code":"contextWindowExceeded""#)
        #expect(try trouble(chat(asked("failed", "max_turn_requests", agent: "codex"), codex))?.kind == .tooLong)
    }

    // MARK: 43, making room

    private func compaction(_ status: String) -> Row {
        ("tool", #"{"kind":"tool","toolKind":"compaction","title":"Compact","status":"\#(status)","rawInput":{"trigger":"auto"}}"#)
    }

    @Test func aChatThatCouldntBeShortenedTriesAgain() throws {
        // The turn also ends as one that is too long, which says less about what was tried.
        for turn in [asked("completed", "end_turn"), asked("failed", "prompt_too_long")] {
            let found = try trouble(chat(turn, answer, compaction("failed")))
            #expect(found?.kind == .noRoom && found?.title == "Couldn’t make room" && detail(found) == nil)
            #expect(found?.isHint == false)
            #expect(found?.action(now: Self.now) == .compactAgain && SessionTrouble.Action.compactAgain.title == "Try again")
        }
    }

    @Test func aChatThatGotItsRoomSaysNothing() throws {
        #expect(try trouble(chat(asked("completed", "end_turn"), compaction("completed"))) == nil)
        // A later try worked, and the agent went on without it.
        #expect(try trouble(chat(asked("completed", "end_turn"), compaction("failed"), compaction("completed"))) == nil)
        #expect(try trouble(chat(asked("completed", "end_turn"), compaction("failed"), answer)) == nil)
    }

    @Test(arguments: ["max_tokens", "budget_exhausted", "max_turn_requests"])
    func anAnswerThatWasCutOffGoesOn(reason: String) throws {
        for status in ["completed", "failed"] {
            let found = try trouble(chat(asked(status, reason), answer))
            #expect(found?.title == "The answer was cut off" && detail(found) == nil)
            #expect(found?.action(now: Self.now) == .goOn && SessionTrouble.Action.goOn.title == "Continue")
        }
    }

    // MARK: 123 and 124, the workspace

    @Test func aWorkspaceThatSleptOrFellSilentGoesOn() throws {
        // The server itself ended these turns, so the chat says that they were cancelled.
        let asleep = try trouble(chat(asked("cancelled", "cancelled"), answer), end("workspaceAsleep"))
        #expect(asleep?.title == "The workspace fell asleep" && asleep?.action(now: Self.now) == .goOn && detail(asleep) == nil)
        let silent = try trouble(chat(asked(), answer), end("workspaceSilent"))
        #expect(silent?.title == "The workspace stopped answering" && silent?.action(now: Self.now) == .goOn)
        #expect(detail(silent) == nil)
    }

    // MARK: Order

    @Test func theMostExactReasonWins() throws {
        func kind(_ reason: String, _ row: Row, end kind: String = "failed") throws -> SessionTrouble.Kind? {
            try trouble(chat(asked("failed", reason), row), end(kind))?.kind
        }
        #expect(try kind("max_tokens", failed("auth-required")) == .signedOut(agent: "Claude Code"))
        #expect(try kind("prompt_too_long", failed("rate-limited")) == .limit(until: nil))
        #expect(try kind("max_tokens", failed("model-unavailable")) == .modelUnavailable("Opus 5.6"))
        #expect(try kind("prompt_too_long", failed("protocol-error")) == .tooLong)
        #expect(try kind("max_tokens", answer, end: "workspaceSilent") == .cutOff)
    }

    // MARK: 126, a connected tool

    @Test func aToolThatNeedsYouIsAGreyHintWithItsSignIn() throws {
        let rows = try chat(asked(), answer, signIn("mcp-tool-call"), step)
        for busy in [true, false] {
            let found = trouble(rows, busy: busy)
            #expect(found == SessionTrouble(id: "tool-\(Self.server)", kind: .toolSignIn(server: Self.server, name: "Linear")))
            #expect(found?.title == "Linear needs you to sign in" && detail(found) == nil && found?.isHint == true)
            #expect(found?.action(now: Self.now) == .signIn(server: Self.server))
        }
        #expect(SessionTrouble.Action.signIn(server: Self.server).title == "Sign in")
        let nameless = signIn("mcp-tool-call", "This MCP server requires sign-in. Connect the server to continue.")
        #expect(try trouble(chat(asked(), nameless), busy: true)?.title == "A tool needs you to sign in")
    }

    @Test func aWaitForASignInLastsUntilTheAgentGoesOn() throws {
        let wait = signIn("mcp-sign-in-wait")
        #expect(try trouble(chat(asked(), wait), busy: true)?.id == "tool-\(Self.server)-wait")
        #expect(try trouble(chat(asked(), wait), busy: false) == nil)
        #expect(try trouble(chat(asked(), wait, answer), busy: true) == nil)
    }

    @Test func aToolYouPutAwayStaysAwayUntilTheAgentWaitsForIt() throws {
        let closed: Set = ["tool-\(Self.server)"]
        let call = signIn("mcp-tool-call"), wait = signIn("mcp-sign-in-wait")
        #expect(try trouble(chat(asked(), call), busy: true, closed: closed) == nil)
        #expect(try trouble(chat(asked(), call, asked(), call), busy: true, closed: closed) == nil)
        #expect(try trouble(chat(asked(), call, wait), busy: true, closed: closed)?.id == "tool-\(Self.server)-wait")
        // The turn's own error comes before the tool, and the tool after it was put away.
        let both = try chat(asked("failed", "error"), call, failed("protocol-error"))
        #expect(trouble(both)?.kind == .stopped)
        #expect(trouble(both, closed: ["turn-m0"])?.isHint == true)
    }

    @Test func otherTroubleWithAToolIsNoSignIn() throws {
        let down = note("mcp-tool-call", "The connection to Linear is unavailable. Retry when it is reachable.",
                        #""cloud":{"source":"mcp","reason":"unreachable","serverId":"\#(Self.server)"}"#)
        #expect(try trouble(chat(asked(), down), busy: true) == nil)
    }

    // MARK: 127, 128 and 147

    @Test func lostWorkStaysUntilYouSawIt() throws {
        let lost = try decode(CloudWorkspaceLostWork.self, ["restored": .string("none"),
                                                            "stoppedAt": .string("2026-12-24T12:00:00.000Z")])
        for rows in try [nil, chat(asked("completed", "end_turn"), answer), chat(asked())] {
            let found = trouble(rows, busy: rows != nil, lostWork: lost)
            #expect(found == SessionTrouble(id: "work-2026-12-24T12:00:00.000Z", kind: .workLost))
            #expect(found?.title == "Some work was lost" && found?.action(now: Self.now) == .gotIt)
            #expect(detail(found) == "The workspace was rebuilt. Work that was never pushed is gone. The chat is complete.")
        }
        #expect(SessionTrouble.Action.gotIt.title == "Got it")
        #expect(try trouble(chat(asked("failed", "error")), lostWork: lost)?.kind == .stopped)
    }

    @Test func theScreensOwnTroublesHaveTheirWords() {
        let full = SessionTrouble(id: "not-saved", kind: .notSaved)
        #expect(full.title == "iPhone is full, not saved" && detail(full) == nil && full.action(now: Self.now) == .tryAgain)
        #expect(SessionTrouble.cloudOff == "Cloud workspaces are off")
    }

    // MARK: 149, reconnecting

    @Test func reconnectingLastsWhileTheRetryIsTheNewestThingTheAgentTold() throws {
        let retry = note("api_retry", "Reconnecting to the provider.")
        let since = Date(timeIntervalSince1970: Double(Self.start) / 1000 + 2)
        let steered: Row = ("text", #"{"kind":"text","role":"user","text":"Hurry","steeredTurnId":"m0"}"#)
        #expect(try SessionTrouble.reconnecting(in: chat(asked(), answer, retry), busy: true) == since)
        #expect(try SessionTrouble.reconnecting(in: chat(asked(), answer, retry, steered), busy: true) == since)
        #expect(try SessionTrouble.reconnecting(in: chat(asked(), answer, retry), busy: false) == nil)
        #expect(try SessionTrouble.reconnecting(in: chat(asked(), answer, retry, answer), busy: true) == nil)
        #expect(try SessionTrouble.reconnecting(in: chat(asked(), answer, retry, asked()), busy: true) == nil)
        #expect(SessionTrouble.reconnecting(in: nil, busy: true) == nil)
        // It is a line in the chat, and no card.
        #expect(try trouble(chat(asked(), answer, retry), busy: true) == nil)
    }

    @Test func theLiveLineFollowsTheMainAgentsRetryUntilNewWorkOrTheEnd() {
        typealias Row = SessionRowsScript.Stored
        let opening = Row.you("Check the notebook")
        let retry = Row(kind: "error_notice", fields: ["code": "api_retry", "severity": "warning", "recoverable": true])
        var helper = retry
        helper.fields["parentToolId"] = "helper"
        let line = "Reconnecting the agent…"
        func live(_ rows: Row...) -> String? { SessionRowsScript.page([opening] + rows, working: true).live?.text }
        #expect(live(retry) == line)
        #expect(live(helper) != line)
        #expect(live(retry, helper) == line)
        #expect(live(retry, .agent("I found it.")) != line)
        #expect(live(retry, .read("notes.md")) != line)
        #expect(SessionRowsScript.page([opening, retry]).live == nil)
    }

    // MARK: 125 and 148, the queue card

    @Test(arguments: [
        ("workspace_start_failed", "The workspace didn’t start"), ("workspace_unavailable", "The workspace didn’t start"),
        ("creator_login_required", "Maya has to connect Claude Code"),
        ("workspace_creator_required", "An admin has to choose a new creator"),
        (ChatSendQueue.missingAgent, "Claude Code isn’t set up"),
        ("agent_login_required", "Claude Code isn’t connected"), ("agent_credentials_unavailable", "Claude Code isn’t set up"),
        ("workspace_archived", "The workspace is archived"), ("conversation_deleted", "This chat was deleted"),
        ("workspace_read_only", "You can’t write here any more"), ("http_403", "You can’t write here any more"),
        ("http_404", "You can’t write here any more"), ("not_found", "You can’t write here any more"), ("mismatched_owner", "You can’t write here any more"),
        ("payload_too_large", "Too large to send"), ("http_413", "Too large to send"), ("prompt_outbox_full", "Too many messages at once"),
        ("rate_limited", "Too many messages at once"), ("not_received", "Couldn’t be sent"),
        ("something_new", "Couldn’t be sent"),
    ])
    func theQueueSaysWhyAMessageWasRefused(code: String, words: String) {
        #expect(SessionTrouble.refusal(code, agent: "Claude Code", creator: "Maya", mine: false) == words)
    }

    @Test func aRefusalReadsWellWithoutANameAndForYourOwnWorkspace() {
        func words(_ agent: String?, _ creator: String?, mine: Bool = false) -> String {
            SessionTrouble.refusal("creator_login_required", agent: agent, creator: creator, mine: mine)
        }
        #expect(words("Claude Code", nil) == "The creator has to connect Claude Code")
        #expect(words(nil, "Maya") == "Maya has to connect the agent")
        #expect(words(nil, nil) == "The creator has to connect the agent")
        #expect(words("Claude Code", "Maya", mine: true) == "Claude Code is signed out\nSign in again in Zeros on your Mac")
        let unnamed = SessionTrouble.refusal("agent_login_required", agent: nil, creator: nil, mine: false)
        #expect(unnamed == "The agent isn’t connected")
        #expect(SessionTrouble.refusal(nil, agent: nil, creator: nil, mine: false) == "Couldn’t be sent")
    }

    // MARK: What the buttons ask the server

    private static let organization = "22222222-2222-4222-8222-222222222222", workspace = "44444444-4444-4444-8444-444444444444"

    private func signedIn(_ server: ToolServer) async throws -> (LiveTransport, OrganizationKey) {
        let config = NativeAuthConfig(channel: .alpha, version: "0.1.0", clientID: server.client)
        let auth = AuthSession.scripted(config: config, send: { try await server.respond($0) }, signedOut: {})
        let page = try await URLComponents(url: auth.begin(), resolvingAgainstBaseURL: false)
        let state = try #require(page?.queryItems?.first { $0.name == "state" }?.value)
        let me = try await auth.complete(#require(URL(string: config.scheme + "://auth/callback#code=trouble&state=" + state)))
        let owner = OrganizationKey(account: .init(environment: config.environment, accountID: me.user.id),
                                    organizationID: Self.organization)
        return (LiveTransport(config: config, auth: auth) { _ in }, owner)
    }

    @Test func aWorkspaceIsWokenRecoveredAndItsLostWorkPutAway() async throws {
        let server = ToolServer(), (transport, owner) = try await signedIn(server), key = owner.workspace(Self.workspace)
        let home = "/v1/cloud-v2/workspaces/\(Self.workspace)"
        await server.answer("\(home)/start", Self.document(Self.workspace))
        await server.answer("\(home)/recover", #"{"error":{"code":"workspace_not_recoverable"}}"#, status: 409)
        await server.answer("\(home)/lost-work/dismiss", Self.document(Self.workspace))
        #expect(try await transport.startWorkspace(key).workspace.id == Self.workspace)
        await #expect { try await transport.recoverWorkspace(key) } throws: {
            ($0 as? CloudRefusal)?.code == "workspace_not_recoverable"
        }
        _ = try await transport.dismissLostWork(key)
        let sent = await server.sent
        #expect(sent.map { $0.url?.path } == ["\(home)/start", "\(home)/recover", "\(home)/lost-work/dismiss"])
        for request in sent {
            #expect(request.httpMethod == "POST" && request.httpBody == Data("{}".utf8))
            #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        }
        // Each tap is a change of its own.
        let keys = try sent.map { try #require($0.value(forHTTPHeaderField: "Idempotency-Key")) }
        #expect(Set(keys).count == 3 && keys.allSatisfy { UUID(uuidString: $0) != nil })
        // An answer about another workspace is none.
        await server.answer("\(home)/start", Self.document("55555555-5555-4555-8555-555555555555"))
        await #expect(throws: ShellError.mismatchedOwner) { try await transport.startWorkspace(key) }
    }

    @Test func aToolsSignInSendsItsSettingsBackAndOpensOnlyAnHttpsPage() async throws {
        let server = ToolServer(), (transport, owner) = try await signedIn(server)
        let tools = "/v1/organizations/\(Self.organization)/extensions"
        let config = #"{"transport":"http","url":"https://mcp.example.invalid"}"#
        await server.answer(tools, #"{"extensions":[{"id":"\#(Self.server)","kind":"mcp","revision":7,"config":\#(config)}]}"#)
        await server.answer("\(tools)/mcp/oauth/start", #"{"authorizationUrl":"https://linear.example.invalid/sign-in?state=1"}"#)
        let page = try await transport.toolSignIn(owner, server: Self.server.uppercased())
        #expect(page.absoluteString == "https://linear.example.invalid/sign-in?state=1")
        let sent = await server.sent
        #expect(sent.count == 2 && sent.first?.url?.query == "kind=mcp" && sent.first?.httpMethod == "GET")
        let body = try JSONDecoder().decode(CloudJSONValue.self, from: #require(sent.last?.httpBody))
        #expect(body == .object(["config": try JSONDecoder().decode(CloudJSONValue.self, from: Data(config.utf8)),
                                 "extensionId": .string(Self.server), "expectedRevision": .integer(7)]))
        let driverKey = "Linear_" + Self.server.replacingOccurrences(of: "-", with: "")
        #expect(try await transport.toolSignIn(owner, server: driverKey) == page)
        await server.answer("\(tools)/mcp/oauth/start", #"{"authorizationUrl":"http://linear.example.invalid/sign-in"}"#)
        await #expect(throws: CloudReadFailure.unavailable) { try await transport.toolSignIn(owner, server: Self.server) }
        // One that was removed since asks for nothing more.
        await server.answer(tools, #"{"extensions":[]}"#)
        let before = await server.sent.count
        await #expect { try await transport.toolSignIn(owner, server: Self.server) } throws: {
            ($0 as? CloudRefusal)?.status == 404
        }
        #expect(await server.sent.count == before + 1)
    }

    @Test func signInUsesTheRepositoryAccountInsteadOfReplacingTheDefault() async throws {
        let server = ToolServer(), (transport, owner) = try await signedIn(server)
        let tools = "/v1/organizations/\(Self.organization)/extensions"
        let account = "99999999-9999-4999-8999-999999999999"
        await server.answer(tools, #"""
        {"extensions":[{"id":"\#(Self.server)","revision":7,"config":{"name":"Linear"},
          "accounts":[{"id":"other","isDefault":true},{"id":"\#(account)","isDefault":false}],
          "accountRepositories":[{"repository":"example/project","accountId":"\#(account)"}]}]}
        """#)
        await server.answer("\(tools)/mcp/oauth/start", #"{"authorizationUrl":"https://linear.example.invalid/sign-in"}"#)
        _ = try await transport.toolSignIn(owner, server: Self.server, repositories: ["example/project"])
        let sent = await server.sent
        let body = try JSONDecoder().decode(CloudJSONValue.self, from: #require(sent.last?.httpBody))
        #expect(body.objectValue?["accountId"] == .string(account))
    }

    private static func document(_ id: String) -> String {
        """
        {"workspace":{"id":"\(id)","organizationId":"\(organization)","name":"Example","repository":"example/project",
         "branch":"zeros/login","baseBranch":"main","state":"starting","createdAt":"2026-12-24T10:00:00.000Z",
         "updatedAt":"2026-12-24T14:00:00.000Z","placement":"cloud","version":2,"capabilities":{"design":false,"browser":false,
         "simulators":false,"terminal":true,"files":true,"git":true,"agents":["claude"]}}}
        """
    }
}

/// Answers sign-in as the provider does, and each path with what was set for it.
private actor ToolServer {
    nonisolated let client = UUID().uuidString
    private var answers: [String: (status: Int, body: String)] = [
        "/v1/me": (200, """
        {"user":{"id":"11111111-1111-4111-8111-111111111111","email":"ada@example.invalid"},"workspaceAccess":"membership",
         "capabilities":{"createOrganization":true,"pro":true},"organizations":[],"teams":[]}
        """),
    ]
    private(set) var sent: [URLRequest] = []

    func answer(_ path: String, _ body: String, status: Int = 200) { answers[path] = (status, body) }

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try #require(request.url)
        let signsIn = url.path == "/user_management/authenticate"
        let answer = try signsIn ? (200, signIn()) : #require(answers[url.path], "Nothing answers \(url.path)")
        if !signsIn, url.path != "/v1/me" { sent.append(request) }
        let head = HTTPURLResponse(url: url, statusCode: answer.0, httpVersion: nil, headerFields: nil)
        return try (Data(answer.1.utf8), #require(head))
    }

    private func signIn() -> String {
        let subject = UUID().uuidString, end = Int(Date().addingTimeInterval(3600).timeIntervalSince1970)
        let claims = Data(#"{"sub":"\#(subject)","sid":"\#(UUID().uuidString)","client_id":"\#(client)","exp":\#(end)}"#.utf8)
            .base64EncodedString().replacingOccurrences(of: "=", with: "")
        return """
        {"access_token":"a.\(claims).b","refresh_token":"\(UUID().uuidString)",
         "user":{"id":"\(subject)","email":"ada@example.invalid","email_verified":true}}
        """
    }
}
