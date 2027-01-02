import Foundation
import ZerosCore

// What the card about a trouble says: the title, the line under it, and its one button.

nonisolated extension SessionTrouble {
    enum Action: Equatable, Sendable {
        case tryAgain
        /// Sends the message by itself at that time.
        case continueThen(Date)
        case chooseModel, compact, goOn
        /// Shortens the chat once more: the same request as `compact`, after one that failed.
        case compactAgain
        /// Opens the sign-in page of a connected tool, by the tool's id.
        case signIn(server: String)
        case newChat, gotIt

        var title: String {
            switch self {
            case .tryAgain, .compactAgain: String(localized: "Try again")
            case .continueThen: String(localized: "Continue then")
            case .chooseModel: String(localized: "Choose a model")
            case .compact: String(localized: "Compact")
            case .goOn: String(localized: "Continue")
            case .signIn: String(localized: "Sign in")
            case .newChat: String(localized: "New chat")
            case .gotIt: String(localized: "Got it")
            }
        }
    }

    var title: String {
        switch kind {
        case .expired: String(localized: "This chat can’t go on")
        case .stopped: String(localized: "The agent stopped")
        case .limit: String(localized: "Usage limit reached")
        case .signedOut(let agent): String(localized: "\(agent) is signed out")
        case .creatorLogin(let agent): Self.creatorConnects(creator, agent)
        case .missingCreator: Self.refusal("workspace_creator_required", agent: nil, creator: nil, mine: false)
        case .planUsage(let percent, let weekly):
            weekly ? String(localized: "\(percent)% of the weekly limit used") : String(localized: "\(percent)% of the 5-hour limit used")
        case .modelUnavailable(let model): String(localized: "\(model) isn’t available")
        case .tooLong: String(localized: "This chat is too long")
        case .noRoom: String(localized: "Couldn’t make room")
        case .cutOff: String(localized: "The answer was cut off")
        case .asleep: String(localized: "The workspace fell asleep")
        case .silent: String(localized: "The workspace stopped answering")
        case .toolSignIn(_, let name?): String(localized: "\(name) needs you to sign in")
        case .toolSignIn(_, nil): String(localized: "A tool needs you to sign in")
        case .workLost: String(localized: "Some work was lost")
        case .notSaved: String(localized: "iPhone is full, not saved")
        }
    }

    /// Only a hint while the agent goes on: not red.
    var isHint: Bool {
        if case .planUsage = kind { return true }
        if case .toolSignIn = kind { return true }
        return false
    }

    /// `now`: a time that has passed is no longer worth a line.
    func detail(now: Date, calendar: Calendar = .current) -> String? {
        switch kind {
        case .stopped: String(localized: "Something went wrong")
        case .limit(let until?) where until > now: Self.worksAgain(at: until, now: now, calendar: calendar)
        case .signedOut: String(localized: "Sign in again in Zeros on your Mac")
        case .workLost:
            String(localized: "The workspace was rebuilt. Work that was never pushed is gone. The chat is complete.")
        case .expired, .creatorLogin, .missingCreator, .planUsage, .limit, .modelUnavailable, .tooLong, .noRoom, .cutOff, .asleep, .silent, .toolSignIn, .notSaved: nil
        }
    }

    /// Nil where the phone can't help.
    func action(now: Date) -> Action? {
        switch kind {
        case .limit(let until?) where until > now: .continueThen(until)
        case .expired: .newChat
        case .stopped, .limit, .notSaved: .tryAgain
        case .signedOut, .creatorLogin, .missingCreator, .planUsage: nil
        case .modelUnavailable: .chooseModel
        case .tooLong: canCompact ? .compact : nil
        case .noRoom: canCompact ? .compactAgain : nil
        case .cutOff, .asleep, .silent: .goOn
        case .toolSignIn(let server, _): .signIn(server: server)
        case .workLost: .gotIt
        }
    }

    /// "Works again at 4:00 PM", with the day when it isn't today: its name within a week, else its date.
    private static func worksAgain(at date: Date, now: Date, calendar: Calendar) -> String {
        let style = Date.FormatStyle(locale: calendar.locale ?? .current, calendar: calendar, timeZone: calendar.timeZone)
        let time = date.formatted(style.hour().minute())
        let today = calendar.startOfDay(for: now)
        let days = calendar.dateComponents([.day], from: today, to: calendar.startOfDay(for: date)).day ?? 0
        guard days > 0 else { return String(localized: "Works again at \(time)") }
        let day = date.formatted(days < 7 ? style.weekday(.wide) : style.day().month(.wide))
        return String(localized: "Works again on \(day) at \(time)")
    }

    /// The pill of a session whose organization turned Cloud workspaces off: it can be read and not written to.
    static var cloudOff: String { String(localized: "Cloud workspaces are off") }

    /// Why a message in the queue card wasn't taken, by the server's code. `agent`: the full name of the agent it was
    /// written for. `creator`: who made the workspace, on whose account its agents run. `mine`: that is you.
    static func refusal(_ reason: String?, agent: String?, creator: String?, mine: Bool) -> String {
        let agentName = agent ?? String(localized: "The agent")
        return switch reason {
        case "workspace_start_failed", "workspace_unavailable": String(localized: "The workspace didn’t start")
        case ChatSendQueue.stoppedEarly: String(localized: "Stopped before it began")
        case ChatSendQueue.changedTooLate: String(localized: "It went out before your change")
        case "creator_login_required" where !mine: creatorConnects(creator, agent)
        case "agent_login_required" where mine, "creator_login_required" where mine:
            String(localized: "\(agentName) is signed out") + "\n" + String(localized: "Sign in again in Zeros on your Mac")
        case "agent_login_required", "creator_login_required": String(localized: "\(agentName) isn’t connected")
        case "workspace_creator_required": String(localized: "An admin has to choose a new creator")
        case ChatSendQueue.missingAgent, "agent_credentials_unavailable": String(localized: "\(agentName) isn’t set up")
        case "workspace_archived": String(localized: "The workspace is archived")
        case "conversation_deleted": String(localized: "This chat was deleted")
        case "workspace_read_only", "not_found", "http_403", "http_404", "mismatched_owner":
            String(localized: "You can’t write here any more")
        case "payload_too_large", "http_413": String(localized: "Too large to send")
        case "prompt_outbox_full", "rate_limited": String(localized: "Too many messages at once")
        default: String(localized: "Couldn’t be sent")
        }
    }

    private static func creatorConnects(_ creator: String?, _ agent: String?) -> String {
        switch (creator, agent) {
        case (let creator?, let agent?): String(localized: "\(creator) has to connect \(agent)")
        case (let creator?, nil): String(localized: "\(creator) has to connect the agent")
        case (nil, let agent?): String(localized: "The creator has to connect \(agent)")
        case (nil, nil): String(localized: "The creator has to connect the agent")
        }
    }
}
