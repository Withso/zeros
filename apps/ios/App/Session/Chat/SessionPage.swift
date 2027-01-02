import Foundation
import ZerosCore

/// One stored message of the chat, read once.
nonisolated struct SessionRow: Identifiable, Equatable, Sendable {
    let id: String
    let kind: String
    let fields: [String: CloudJSONValue]
    let permission: String?
    let availability: TranscriptSnapshot.Availability
    /// When it was stored, in milliseconds since 1970.
    let createdAt: Int?
    private let payload: String

    /// Nil when the payload isn't an object: a newer kind of message, or a broken one.
    init(id: String, kind: String, payload: String, createdAt: Int?, permission: String? = nil,
         availability: TranscriptSnapshot.Availability = .available) {
        self.availability = availability
        self.id = id
        self.kind = kind
        self.payload = payload
        self.permission = permission
        self.createdAt = createdAt
        fields = (try? JSONDecoder().decode([String: CloudJSONValue].self, from: Data(payload.utf8))) ?? [:]
    }

    static func == (left: Self, right: Self) -> Bool {
        left.id == right.id && left.kind == right.kind && left.payload == right.payload && left.permission == right.permission
            && left.availability == right.availability
    }
}

/// How a step, a helper or a task stands.
nonisolated enum SessionState: Equatable, Sendable { case running, done, failed }

/// One step of the agent: a row in the sheet of its group.
nonisolated struct SessionStep: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case thought, said, read, picture, edited, deleted, moved, command, searched, listed, web, opened
        case helper, connector, pullRequest, skill, tasks, waited, other
    }

    let row: SessionRow
    let kind: Kind
    /// What it did: "Ran the iPhone tests", "Read ActivityLead.swift".
    let title: String
    /// What it does while it runs: "Running the iPhone tests".
    let doing: String
    let state: SessionState
    var added: Int?
    var removed: Int?
    /// Small words at its right: "3 of 5".
    var note: String?
    var startedAt: Int?
    var endedAt: Int?

    var id: String { row.id }
}

/// The steps between two things the agent said: one grey line in the chat, opened as a sheet from below.
nonisolated struct SessionWork: Identifiable, Equatable, Sendable {
    /// The same while steps are added at its end.
    let id: String
    var steps: [SessionStep]
    /// "Edited 2 files, ran 1 command", "Ran 4 commands (1 failed)".
    var title: String
    var startedAt: Int? { steps.first?.startedAt }
}

/// The last line of a chat while the agent works: what it does now, and for how long.
nonisolated struct SessionLive: Equatable, Sendable {
    /// "Thinking", "Running the iPhone tests", "Writing", "Waiting for 2 helpers".
    let text: String
    /// When what it counts began, in milliseconds since 1970.
    let since: Int?
    /// The group at work, which a tap opens. Nil when there is nothing to open.
    var work: SessionWork?
    /// Nothing works, something is waited for: background tasks, or the agent that comes back. The loader stands there
    /// in place of the agent's mark.
    var waits = false
}

/// A photo or file you sent with a message.
nonisolated struct SessionAttachment: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let mimeType: String?
    let isImage: Bool
    let bytes: Int?
    /// Where the workspace keeps it.
    let path: String?
    /// A small picture that came with the message, as a data address.
    let thumbnail: String?
}

/// Your message, or a teammate's.
nonisolated struct SessionMessage: Identifiable, Equatable, Sendable {
    let id: String
    let text: String
    let attachments: [SessionAttachment]
    let sentAt: Int?
    /// It can be changed and sent again: it is yours, it started a turn, and the agent has it.
    let canEdit: Bool
}

/// What the agent said.
nonisolated struct SessionWords: Identifiable, Equatable, Sendable {
    let id: String
    let text: String
    let blocks: [SessionBlock]
    /// Your message this answers, for the answer's details.
    let turn: String?
    /// The last words of a finished turn.
    let isAnswer: Bool
    /// They are being written now.
    let isWriting: Bool
}

/// A status note in the chat.
nonisolated struct SessionLine: Identifiable, Equatable, Sendable {
    let id: String
    /// "Context compacted", "Switched to Plan", "Now with Sonnet 5.6".
    let text: String
    /// It is under way: the loader stands before the words.
    var working = false
    var switchName: String?
    var sourceIDs: [String]?
}

/// A helper agent.
nonisolated struct SessionHelper: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    /// What it was asked to do.
    let task: String?
    let state: SessionState
    /// The second line: what it does now, what it found, or what went wrong.
    let line: String?
    let startedAt: Int?
    let endedAt: Int?
    /// It goes on while you talk with the agent.
    let inBackground: Bool
    /// Its id among the workspace's background tasks.
    let taskID: String?
    /// What its own page shows.
    let items: [SessionItem]
    let live: SessionLive?
}

nonisolated struct SessionHelpers: Identifiable, Equatable, Sendable {
    let id: String
    let helpers: [SessionHelper]
}

/// One thing in the chat, from top to bottom.
nonisolated enum SessionItem: Identifiable, Equatable, Sendable {
    case message(SessionMessage)
    case words(SessionWords)
    case work(SessionWork)
    case helpers(SessionHelpers)
    case line(SessionLine)
    /// Questions the agent asked that are over, and a plan you answered: `SessionAnsweredQuestion.all(in:)`, `SessionPlan`.
    case answered(id: String, items: [SessionAnsweredQuestion])
    case plan(SessionRow)
    /// A quiet word of the workspace itself.
    case note(id: String, text: String)
    /// A kind of message this version doesn't know.
    case unknown(id: String)

    var id: String {
        switch self {
        case .message(let message): message.id
        case .words(let words): words.id
        case .work(let work): "work-" + work.id
        case .helpers(let helpers): "helpers-" + helpers.id
        case .line(let line): line.id
        case .plan(let row): row.id
        case .answered(let id, _): id
        case .note(let id, _), .unknown(let id): id
        }
    }
}

/// What a turn took, for an answer's Details.
nonisolated struct SessionTurn: Equatable, Sendable {
    /// The agent's id, such as `claude`, and the model's.
    var agent: String?
    var model: String?
    var effort: String?
    var startedAt: Int?
    var endedAt: Int?
    /// Tokens: read, of these from the cache, and written.
    var read: Int?
    var cached: Int?
    var written: Int?
    var dollars: Double?
}

/// A chat as the new screen shows it, worked out of its stored rows away from the screen.
nonisolated struct SessionPage: Equatable, Sendable {
    var items: [SessionItem] = []
    /// By the id of the last group of steps in each finished turn.
    var changes: [String: SessionTurnFiles] = [:]
    /// The request still open in stored history, for readers without a live connection.
    var pendingAsk: SessionStoredAsk?
    var pendingID: String?
    var pendingCount = 0
    /// For a shared review, the opening message whose sender owns it, keyed by review or written plan id.
    var planTurns: [String: String] = [:]
    /// What the agent does now; nil when it doesn't work.
    var live: SessionLive?
    /// By your message's id.
    var turns: [String: SessionTurn] = [:]
    /// Every helper by its id, also one that a helper started.
    var helpers: [String: SessionHelper] = [:]
    /// The chat's first message is loaded.
    var startsHere = false
}

/// What the page depends on besides the rows.
nonisolated struct SessionPageInputs: Equatable, Sendable {
    /// A turn runs.
    var working = false
    /// The message this phone sent last, while its turn isn't known to have ended.
    var delivered: String?
    /// When it was sent, in milliseconds since 1970.
    var deliveredAt: Int?
    /// In-between messages stand in the chat; off, they are rows of their group.
    var showsNotes = true
    /// The workspace's background tasks.
    var tasks: [SessionTask] = []
    /// The workspace hasn't said yet what goes on in the background.
    var awaitsTasks = false
    /// The agent has answered and only waits for them, as the workspace says it.
    var waitsForTasks = false
    /// The agent waits for your answer or your permission, which is asked for above the field.
    var waitsForYou = false
    /// The Codex plan that already stands in the dock.
    var waitingPlan: String?
    var approvedPlans: Set<String> = []
    var partialTurns: Set<String> = []
    var stopping = false
}

/// A command or helper that goes on while you talk with the agent, as the workspace lists it.
nonisolated struct SessionTask: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable { case command, agent, workflow, wakeup }
    let id: String
    let kind: Kind
    let name: String
    let command: String?
    let startedAt: Int?
    let summary: String?
    /// The tool it used last, by the provider's name.
    let lastTool: String?
    /// When a planned wake-up is due.
    let dueAt: Int?
}
