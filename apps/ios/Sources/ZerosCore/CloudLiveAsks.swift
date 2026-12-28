import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// The app-bridge link the Mac keeps to a cloud workspace, cut down to what the phone needs: the agent's live questions
/// and approvals for one chat, and the answers to them. A ticket from `POST …/connect` opens one socket.
public struct CloudBridgeTicket: Decodable, Sendable, Equatable {
    public let url: String
    public let protocols: [String]
    public let expiresAt: String

    public init(url: String, protocols: [String], expiresAt: String) {
        self.url = url
        self.protocols = protocols
        self.expiresAt = expiresAt
    }

    /// The ticket's own subprotocols, then explicit-wake, so nothing the phone sends ever wakes a sleeping workspace.
    public var offeredProtocols: [String] { protocols + [CloudBridge.explicitWake] }

    /// A secure socket URL on the ticket's own scheme; nil for anything else.
    public var socketURL: URL? {
        guard let url = URL(string: url), url.scheme == "wss", url.host != nil else { return nil }
        return url
    }
}

public enum CloudBridge {
    public static let explicitWake = "zeros.cloud.v2.explicit-wake"
    /// The bridge protocol version this client speaks (the shared protocol package's version file).
    public static let protocolVersion = 22
    /// The ticket and the relay upgrade are separate requests. Both advertise the live connection's features.
    public static let connectFeatures = [
        "workspace-title-code-points",
        "workspace-repositories-v1",
        "setup-rerun-v1",
        "interaction-result-v1",
        "context-compact-v1",
        "cut-revision-v1",
        "attachment-resume-v1",
        "mcp-form-fields-v1",
        "file-sizes-v1",
        "merge-preview-v1",
    ].joined(separator: ", ")

    /// `POST …/workspaces/:id/connect?wakePolicy=explicit` for one workspace, asking for a ticket without waking it.
    public static func connectRequest(workspace: URL, idempotencyKey: String) throws -> URLRequest {
        guard var parts = URLComponents(url: workspace.appending(component: "connect"), resolvingAgainstBaseURL: true)
        else { throw URLError(.badURL) }
        parts.queryItems = [URLQueryItem(name: "wakePolicy", value: "explicit")]
        guard let url = parts.url else { throw URLError(.badURL) }
        var request = CloudWorkspaceAPI.request(to: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        request.setValue(connectFeatures, forHTTPHeaderField: "X-Zeros-Client-Features")
        request.httpBody = connectBody
        return request
    }
    /// The connect body: never wake the workspace to answer.
    public static let connectBody = Data(#"{"wake":false}"#.utf8)
    /// How long the Mac waits for the workspace to take an answer.
    public static let answerTimeout: Duration = .seconds(10)
}

/// A question the agent is waiting on.
public struct LiveQuestion: Sendable, Equatable, Identifiable {
    public struct Option: Sendable, Equatable, Identifiable, Decodable {
        public let id: String
        public let label: String
        public let description: String?
        /// Picking it clears every other pick, and any other pick clears it.
        public let exclusive: Bool
        /// A page the phone opens once this option is picked and sent.
        public let opens: URL?

        public init(id: String, label: String, description: String? = nil, exclusive: Bool = false, opens: URL? = nil) {
            self.id = id
            self.label = label
            self.description = description
            self.exclusive = exclusive
            self.opens = opens
        }

        private enum CodingKeys: String, CodingKey { case id, label, description, exclusive, externalAction }
        private struct Action: Decodable { let kind: String; let url: String }

        public init(from decoder: any Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            let action = try values.decodeIfPresent(Action.self, forKey: .externalAction)
            // Only a web page: nothing an agent names may start another app.
            let page = action.flatMap { $0.kind == "open-url" ? URL(string: $0.url) : nil }
            try self.init(id: values.decode(String.self, forKey: .id), label: values.decode(String.self, forKey: .label),
                          description: values.decodeIfPresent(String.self, forKey: .description),
                          exclusive: values.decodeIfPresent(Bool.self, forKey: .exclusive) ?? false,
                          opens: page?.scheme == "https" && page?.host != nil ? page : nil)
        }
    }

    /// The name a form gives one of its fields.
    public struct Field: Sendable, Equatable, Decodable {
        public let label: String
        public let description: String?

        public init(label: String, description: String? = nil) {
            self.label = label
            self.description = description
        }
    }

    public struct Item: Sendable, Equatable, Identifiable {
        public let id: String
        public let prompt: String
        public let header: String?
        public let multiSelect: Bool
        public let allowOther: Bool
        public let secret: Bool
        public let options: [Option]
        /// The provider's own preselection.
        public let defaults: [String]
        /// The provider's own words in the free answer.
        public let defaultText: String?
        /// An empty free answer is an answer.
        public let allowsEmptyText: Bool
        /// Spaces around the words belong to the answer.
        public let keepsSpaces: Bool
        /// Each option answers at once, with no Send of its own.
        public let direct: Bool
        /// The shorter words for a question whose options answer at once.
        public let approvalPrompt: String?
        /// Set when this is one field of a connected tool's form.
        public let field: Field?

        public init(id: String, prompt: String, header: String? = nil, multiSelect: Bool = false, allowOther: Bool = false,
                    secret: Bool = false, options: [Option] = [], defaults: [String] = [], defaultText: String? = nil,
                    allowsEmptyText: Bool = false, keepsSpaces: Bool = false, direct: Bool = false,
                    approvalPrompt: String? = nil, field: Field? = nil) {
            self.id = id
            self.prompt = prompt
            self.header = header
            self.multiSelect = multiSelect
            self.allowOther = allowOther
            self.secret = secret
            self.options = options
            self.defaults = defaults
            self.defaultText = defaultText
            self.allowsEmptyText = allowsEmptyText
            self.keepsSpaces = keepsSpaces
            self.direct = direct
            self.approvalPrompt = approvalPrompt
            self.field = field
        }
    }

    /// A connected tool's form: every item is one of its fields.
    public struct Form: Sendable, Equatable, Decodable {
        public let server: String?
        public let host: String?
        public let message: String?

        public init(server: String? = nil, host: String? = nil, message: String? = nil) {
            self.server = server
            self.host = host
            self.message = message
        }
    }

    /// The question id the answer names.
    public let id: String
    public let chatId: String
    public let executionId: String
    public let actingUserId: String?
    public let nativeRequestId: String
    /// False: the agent goes on without waiting, and the answer also goes out as the next message.
    public let blocking: Bool
    public let items: [Item]
    /// Declining is its own answer, beside leaving the question.
    public let allowsDecline: Bool
    /// When the workspace stops waiting and the agent decides alone.
    public let expiresAt: Date?
    public let form: Form?

    public init(id: String, chatId: String, executionId: String, nativeRequestId: String, blocking: Bool, items: [Item],
                allowsDecline: Bool = false, expiresAt: Date? = nil, form: Form? = nil, actingUserId: String? = nil) {
        self.id = id
        self.chatId = chatId
        self.executionId = executionId
        self.actingUserId = actingUserId
        self.nativeRequestId = nativeRequestId
        self.blocking = blocking
        self.items = items
        self.allowsDecline = allowsDecline
        self.expiresAt = expiresAt
        self.form = form
    }

    /// A form is drawn as one only when each of its items names its field.
    public var isForm: Bool { form != nil && items.allSatisfy { $0.field != nil } }

    /// What the next message says for a question the agent didn't wait on, as the Mac words it. The worker reads it as
    /// an ordinary message, so it stays in English. A secret never goes into the chat.
    public func followUp(_ answers: [LiveAnswer]) -> String {
        let lines = items.compactMap { item -> String? in
            guard let answer = answers.first(where: { $0.questionId == item.id }) else { return nil }
            if item.secret { return "- \(item.prompt) → ••••" }
            let labels = answer.selectedOptionIds.map { id in item.options.first { $0.id == id }?.label ?? id }
            let value = (labels + [answer.freeText].compactMap { $0 }.filter { !$0.isEmpty }).joined(separator: ", ")
            return "- \(item.prompt) → \(value)"
        }
        return "Answering your question(s):\n" + lines.joined(separator: "\n")
    }
}

/// An approval the agent is waiting on, for a command or tool call.
public struct LiveApproval: Sendable, Equatable, Identifiable {
    public enum Kind: String, Sendable, Equatable {
        case allowOnce = "allow_once", allowAlways = "allow_always", allowAlwaysProject = "allow_always_project"
        case rejectOnce = "reject_once", rejectAlways = "reject_always"
    }

    public struct Option: Sendable, Equatable, Identifiable {
        public let id: String
        public let name: String
        public let kind: Kind?

        public init(id: String, name: String, kind: Kind?) {
            self.id = id
            self.name = name
            self.kind = kind
        }
    }

    /// The call the agent wants to make, as the provider sent it.
    public struct Call: Sendable, Equatable {
        public let id: String?
        public let title: String
        public let kind: String?
        public let input: [String: CloudJSONValue]

        public init(id: String? = nil, title: String, kind: String? = nil, input: [String: CloudJSONValue] = [:]) {
            self.id = id
            self.title = title
            self.kind = kind
            self.input = input
        }
    }

    /// A connected tool that asks before each use.
    public struct Tool: Sendable, Equatable, Decodable {
        public let server: String
        public let tool: String
        public let account: String?

        public init(server: String, tool: String, account: String? = nil) {
            self.server = server
            self.tool = tool
            self.account = account
        }
    }

    /// The permission id the answer names.
    public let id: String
    public let chatId: String
    public let executionId: String
    public let actingUserId: String?
    public let title: String
    /// What exactly would run: the command, or the file or target the tool names.
    public let detail: String?
    /// The detail is a shell command.
    public let isCommand: Bool
    /// What the agent says the call will do, when it says.
    public let summary: String?
    /// Every option the workspace sent.
    public let options: [Option]
    public let call: Call
    /// The provider's own words for the question, which stand above ours.
    public let heading: String?
    /// What is approved, in full, when the workspace words it itself.
    public let text: String?
    /// Short facts about the call, such as the phases of a workflow.
    public let facts: [String]
    public let tool: Tool?
    /// Asked every time: only once, never for longer, and no earlier choice answers it.
    public let everyTime: Bool
    /// The workspace may also keep an "Always allow" for an ask that is otherwise asked every time.
    public let offersAlways: Bool
    /// Whether "Allow for this chat" may answer the next one like it on this phone.
    public let remembers: Bool

    public init(id: String, chatId: String, executionId: String, title: String, detail: String? = nil, isCommand: Bool = false,
                summary: String? = nil, options: [Option], call: Call? = nil, heading: String? = nil, text: String? = nil,
                facts: [String] = [], tool: Tool? = nil, everyTime: Bool = false, offersAlways: Bool = false, remembers: Bool = true,
                actingUserId: String? = nil) {
        self.id = id
        self.chatId = chatId
        self.executionId = executionId
        self.actingUserId = actingUserId
        self.title = title
        self.detail = detail
        self.isCommand = isCommand
        self.summary = summary
        self.options = options
        self.call = call ?? Call(title: title)
        self.heading = heading
        self.text = text
        self.facts = facts
        self.tool = tool
        self.everyTime = everyTime
        self.offersAlways = offersAlways
        self.remembers = remembers
    }

    public var allowOnce: Option? { options.first { $0.kind == .allowOnce } }
    public var deny: Option? { options.first { $0.kind == .rejectOnce } }
    /// Choices that change what the agent may do from now on: allow for the chat or the workspace, remember a command
    /// rule, allow or block a host. Each means only what the provider names it, so each keeps that name.
    public var lasting: [Option] {
        options.filter { [.allowAlways, .allowAlwaysProject, .rejectAlways].contains($0.kind) }
    }
    /// The lasting choices the card may offer: none for an ask that is asked every time, unless the workspace says so.
    public var offered: [Option] {
        guard everyTime else { return lasting }
        return offersAlways ? options.filter { $0.kind == .allowAlways } : []
    }
    /// A provider's own options of no kind the card knows, offered as it names them when there is nothing else.
    public var unknown: [Option] { allowOnce == nil && deny == nil && lasting.isEmpty ? options : [] }

    /// The plan Claude wants to leave Plan mode with, in Markdown.
    public var plan: String? {
        guard call.title.caseInsensitiveCompare("ExitPlanMode") == .orderedSame, case .string(let plan)? = call.input["plan"],
              !plan.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return plan
    }
}

public enum LiveAsk: Sendable, Equatable, Identifiable {
    case question(LiveQuestion), approval(LiveApproval)

    public var id: String {
        switch self {
        case .question(let question): "q:" + question.id
        case .approval(let approval): "p:" + approval.id
        }
    }

    /// Which card stands in front: what holds the agent up before what doesn't, an approval before a question.
    var rank: Int {
        switch self {
        case .approval: 0
        case .question(let question): question.blocking ? 1 : 2
        }
    }
}

/// "Allow for this chat" on this phone, as on the Mac: every later call of the same tool in the chat.
public struct LiveAllowance: Sendable, Hashable {
    let kind: String?
    let title: String

    /// Nil for a call that is asked every time or that the provider keeps its own rules for.
    public init?(_ approval: LiveApproval) {
        guard approval.remembers, !approval.everyTime, approval.plan == nil else { return nil }
        kind = approval.call.kind
        title = approval.call.title
    }

    /// The option that answers `approval` under this rule.
    public func option(for approval: LiveApproval) -> LiveApproval.Option? {
        guard LiveAllowance(approval) == self else { return nil }
        return approval.options.first { $0.kind == .allowAlways } ?? approval.allowOnce
    }
}

/// How a question ended in the workspace. An approval's end says nothing about how.
public enum LiveAskOutcome: String, Sendable, Equatable {
    case answered, declined, dismissed
}

/// One answer to one question of a live ask.
public struct LiveAnswer: Sendable, Equatable {
    public let questionId: String
    public let selectedOptionIds: [String]
    public let freeText: String?

    public init(questionId: String, selectedOptionIds: [String], freeText: String? = nil) {
        self.questionId = questionId
        self.selectedOptionIds = selectedOptionIds
        self.freeText = freeText
    }
}

/// A result belongs to one request. A retry can return the first reply's ID.
public struct InteractionResult: Codable, Sendable, Equatable {
    public let reason: String
    public let replyId: String?

    public func ending(replies: Set<String> = []) -> LiveAskSession.Ending.How {
        switch reason {
        case "answered": replyId.map(replies.contains) == true ? .answeredHere : .answeredElsewhere
        case "expired": .tooLate
        default: .ended
        }
    }
}

/// What the workspace sends that the phone acts on. Every other frame is ignored.
public enum BridgeServerFrame: Sendable, Equatable {
    case ready(capabilities: [String])
    case rejected
    /// The chat's session is open; `executionId` names it for a request about the session itself.
    case loaded(executionId: String? = nil, actingUserId: String? = nil, canCompact: Bool? = nil)
    case turn(chatId: String, executionId: String, actingUserId: String?)
    case ask(LiveAsk)
    case settled(chatId: String?, askID: String, outcome: LiveAskOutcome? = nil, result: InteractionResult? = nil)
    case accepted(requestId: String)
    case failed(requestId: String?, code: String, message: String)
    case ignored

    private struct Envelope: Decodable { let type: String }
    private struct Ready: Decodable { let capabilities: [String]? }
    private struct Loaded: Decodable {
        let executionId, actingUserId: String?
        let canCompact: Bool?
    }
    private struct SessionUpdate: Decodable {
        let chatId, executionId: String
        let notification: Notification
        struct Notification: Decodable {
            let update: Update
            struct Update: Decodable { let sessionUpdate: String; let state, actingUserId: String? }
        }
    }
    private struct QuestionFrame: Decodable {
        let chatId: String
        let questionId: String
        let actingUserId: String?
        let request: Request
        struct Request: Decodable {
            let sessionId: String
            let executionId: String?
            let questionId: String
            let nativeRequestId: String
            let blocking: Bool
            let questions: [Spec]
            let allowDecline: Bool?
            let expiresAt: Double?
            let mcpForm: LiveQuestion.Form?
        }
        struct Spec: Decodable {
            let id: String
            let prompt: String
            let header: String?
            let multiSelect: Bool?
            let allowOther: Bool
            let secret: Bool?
            let options: [LiveQuestion.Option]
            let defaultOptionIds: [String]?
            let defaultFreeText: String?
            let allowEmptyFreeText: Bool?
            let preserveFreeText: Bool?
            let presentation: String?
            let approvalPrompt: String?
            let mcpField: LiveQuestion.Field?
        }
    }
    private struct PermissionFrame: Decodable {
        let chatId: String
        let permissionId: String
        let actingUserId: String?
        let request: Request
        struct Request: Decodable {
            let sessionId: String
            let executionId: String?
            let toolCall: ToolCall
            let options: [PermissionOption]
            let autoResolution: String?
            let title: String?
            let text: String?
            let contextItems: [String]?
            let allowLocalPolicies: Bool?
            let requiresExplicitApproval: Bool?
            let offersAlways: Bool?
            let mcpTool: LiveApproval.Tool?
        }
        struct ToolCall: Decodable {
            let toolCallId: String?
            let title: String
            let kind: String?
            let rawInput: CloudJSONValue?
        }
        struct PermissionOption: Decodable {
            let optionId: String
            let name: String
            let kind: String
        }
    }
    private struct QuestionSettled: Decodable {
        let chatId: String?
        let questionId: String
        let outcome: Outcome?
        let result: InteractionResult?
        /// The protocol sends an object; a plain word is read too.
        struct Outcome: Decodable {
            let word: String?
            private enum CodingKeys: String, CodingKey { case outcome }
            init(from decoder: any Decoder) throws {
                if let word = try? decoder.singleValueContainer().decode(String.self) { self.word = word; return }
                word = try? decoder.container(keyedBy: CodingKeys.self).decode(String.self, forKey: .outcome)
            }
        }
    }
    private struct PermissionSettled: Decodable { let chatId: String?; let permissionId: String; let result: InteractionResult? }
    private struct Accepted: Decodable { let requestId: String }
    private struct Failure: Decodable { let requestId: String?; let code: String; let message: String }

    /// Throws for a known frame that doesn't match its shape.
    public static func parse(_ data: Data) throws -> Self {
        let decoder = JSONDecoder()
        switch try decoder.decode(Envelope.self, from: data).type {
        case "ENGINE_READY": return .ready(capabilities: try decoder.decode(Ready.self, from: data).capabilities ?? [])
        case "CONNECTION_REJECTED": return .rejected
        case "AGENT_SESSION_LOADED":
            let frame = try decoder.decode(Loaded.self, from: data)
            return .loaded(executionId: frame.executionId, actingUserId: frame.actingUserId, canCompact: frame.canCompact)
        case "AGENT_SESSION_UPDATE":
            guard let frame = try? decoder.decode(SessionUpdate.self, from: data),
                  frame.notification.update.sessionUpdate == "turn_state" else { return .ignored }
            let update = frame.notification.update
            return .turn(chatId: frame.chatId, executionId: frame.executionId,
                         actingUserId: update.state == "running" ? update.actingUserId : nil)
        case "AGENT_QUESTION_REQUEST":
            let frame = try decoder.decode(QuestionFrame.self, from: data)
            let request = frame.request
            // Each question needs its own id: the answer names them, and the workspace takes one answer per id.
            guard request.questionId == frame.questionId, !request.questions.isEmpty,
                  Set(request.questions.map(\.id)).count == request.questions.count else { return .ignored }
            let items = request.questions.map { spec in
                LiveQuestion.Item(id: spec.id, prompt: spec.prompt, header: spec.header, multiSelect: spec.multiSelect ?? false,
                                  allowOther: spec.allowOther, secret: spec.secret ?? false, options: spec.options,
                                  defaults: spec.defaultOptionIds ?? [],
                                  defaultText: spec.secret == true ? nil : spec.defaultFreeText,
                                  allowsEmptyText: spec.allowEmptyFreeText ?? false, keepsSpaces: spec.preserveFreeText ?? false,
                                  direct: spec.presentation == "one_click_approval",
                                  approvalPrompt: spec.approvalPrompt, field: spec.mcpField)
            }
            return .ask(.question(LiveQuestion(id: frame.questionId, chatId: frame.chatId,
                                               executionId: request.executionId ?? request.sessionId,
                                               nativeRequestId: request.nativeRequestId, blocking: request.blocking,
                                               items: items, allowsDecline: request.allowDecline ?? false,
                                               expiresAt: request.expiresAt.map { Date(timeIntervalSince1970: $0 / 1000) },
                                               form: request.mcpForm, actingUserId: frame.actingUserId)))
        case "AGENT_PERMISSION_REQUEST":
            let frame = try decoder.decode(PermissionFrame.self, from: data)
            let request = frame.request
            // Already decided without you: nothing to show and nothing to send.
            guard request.autoResolution == nil, !request.options.isEmpty else { return .ignored }
            let options = request.options.map {
                LiveApproval.Option(id: $0.optionId, name: $0.name, kind: LiveApproval.Kind(rawValue: $0.kind))
            }
            var input: [String: CloudJSONValue] = [:]
            if case .object(let fields)? = request.toolCall.rawInput { input = fields }
            let call = LiveApproval.Call(id: request.toolCall.toolCallId, title: request.toolCall.title,
                                         kind: request.toolCall.kind, input: input)
            return .ask(.approval(LiveApproval(id: frame.permissionId, chatId: frame.chatId,
                                               executionId: request.executionId ?? request.sessionId,
                                               title: request.title ?? request.toolCall.title,
                                               detail: Self.detail(request.toolCall.rawInput),
                                               isCommand: Self.command(request.toolCall.rawInput),
                                               summary: Self.summary(request.toolCall.rawInput), options: options, call: call,
                                               heading: request.title.flatMap(Self.filled), text: request.text.flatMap(Self.filled),
                                               facts: (request.contextItems ?? []).compactMap(Self.filled), tool: request.mcpTool,
                                               everyTime: request.requiresExplicitApproval ?? false,
                                               offersAlways: request.offersAlways ?? false,
                                               remembers: request.allowLocalPolicies ?? true, actingUserId: frame.actingUserId)))
        case "AGENT_QUESTION_SETTLED":
            let frame = try decoder.decode(QuestionSettled.self, from: data)
            return .settled(chatId: frame.chatId, askID: "q:" + frame.questionId,
                            outcome: frame.outcome?.word.flatMap(LiveAskOutcome.init(rawValue:)), result: frame.result)
        case "AGENT_PERMISSION_SETTLED":
            let frame = try decoder.decode(PermissionSettled.self, from: data)
            return .settled(chatId: frame.chatId, askID: "p:" + frame.permissionId, result: frame.result)
        case "WORKSPACE_RESPONSE": return .accepted(requestId: try decoder.decode(Accepted.self, from: data).requestId)
        case "AGENT_ERROR":
            let frame = try decoder.decode(Failure.self, from: data)
            return .failed(requestId: frame.requestId, code: frame.code, message: frame.message)
        default: return .ignored
        }
    }

    private static func filled(_ text: String) -> String? {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
    }

    /// One argument as a shell would need it, so `["tool", "a b"]` doesn't read the same as `["tool", "a", "b"]`.
    static func shellWord(_ word: String) -> String {
        let plain = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_./:=@%+,"))
        guard word.isEmpty || word.unicodeScalars.contains(where: { !plain.contains($0) }) else { return word }
        return "'" + word.replacingOccurrences(of: "'", with: #"'\''"#) + "'"
    }

    private static func command(_ input: CloudJSONValue?) -> Bool {
        guard case .object(let fields)? = input else { return false }
        switch fields["command"] {
        case .string(let value)?: return !value.isEmpty
        case .array(let parts)?: return !parts.isEmpty
        default: return false
        }
    }

    private static func summary(_ input: CloudJSONValue?) -> String? {
        guard case .object(let fields)? = input, case .string(let value)? = fields["description"] else { return nil }
        let line = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return line.isEmpty ? nil : String(line.prefix(300))
    }

    /// The exact command, else the path or target the tool names.
    private static func detail(_ input: CloudJSONValue?) -> String? {
        guard case .object(let fields)? = input else { return nil }
        for key in ["command", "file_path", "path", "url", "pattern", "query"] {
            if case .string(let value)? = fields[key], !value.isEmpty { return value }
            if key == "command", case .array(let parts)? = fields[key] {
                let words = parts.compactMap { part -> String? in if case .string(let word) = part { word } else { nil } }
                if !words.isEmpty { return words.map(Self.shellWord).joined(separator: " ") }
            }
        }
        return nil
    }
}

/// What the phone sends, each as one bridge frame with its own id.
public enum BridgeClientFrame: Sendable, Equatable {
    case connected
    case load(agentId: String, chatId: String)
    case approve(LiveApproval, optionId: String)
    case answer(LiveQuestion, [LiveAnswer])
    case decline(LiveQuestion)
    /// Leaves the question: the agent goes on with its own judgment.
    case dismiss(LiveQuestion)
    /// Asks the agent to shorten the chat it keeps in mind.
    case compact(agentId: String, executionId: String)

    public func encoded(id: String, at date: Date) -> String {
        var frame: [String: Any] = ["id": id, "source": "browser",
                                    "timestamp": Int((date.timeIntervalSince1970 * 1000).rounded(.down))]
        switch self {
        case .connected:
            frame["type"] = "CONNECTED"
            frame["protocolVersion"] = CloudBridge.protocolVersion
            frame["capabilities"] = [String]()
        case let .load(agentId, chatId):
            frame["type"] = "AGENT_LOAD_SESSION"
            frame["agentId"] = agentId
            frame["chatId"] = chatId
            frame["adoptOnly"] = true
        case let .approve(approval, optionId):
            frame["type"] = "AGENT_PERMISSION_RESPONSE"
            frame["chatId"] = approval.chatId
            frame["executionId"] = approval.executionId
            frame["permissionId"] = approval.id
            frame["response"] = ["outcome": ["outcome": "selected", "optionId": optionId]]
        case let .answer(question, answers):
            frame["type"] = "AGENT_QUESTION_RESPONSE"
            frame["chatId"] = question.chatId
            frame["executionId"] = question.executionId
            frame["questionId"] = question.id
            frame["nativeRequestId"] = question.nativeRequestId
            let list: [[String: Any]] = answers.map { answer in
                var entry: [String: Any] = ["questionId": answer.questionId, "selectedOptionIds": answer.selectedOptionIds]
                if let text = answer.freeText { entry["freeText"] = text }
                return entry
            }
            frame["response"] = ["outcome": ["outcome": "answered", "answers": list]]
        case let .decline(question), let .dismiss(question):
            var word = "declined"
            if case .dismiss = self { word = "dismissed" }
            frame["type"] = "AGENT_QUESTION_RESPONSE"
            frame["chatId"] = question.chatId
            frame["executionId"] = question.executionId
            frame["questionId"] = question.id
            frame["nativeRequestId"] = question.nativeRequestId
            frame["response"] = ["outcome": ["outcome": word]]
        case let .compact(agentId, executionId):
            frame["type"] = "AGENT_COMPACT"
            frame["agentId"] = agentId
            frame["executionId"] = executionId
            frame["sessionId"] = executionId
        }
        let data = (try? JSONSerialization.data(withJSONObject: frame, options: [.sortedKeys])) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }
}

/// One chat's live asks over one socket: what is waiting, which answer is on its way, and what to send next.
/// Pure, so the socket around it stays thin and this can be tested without one.
public struct LiveAskSession: Sendable, Equatable {
    public enum AnswerState: Sendable, Equatable {
        case sending
        /// The ask ended before the answer reached it.
        case expired
        /// No word from the workspace in time; it can be answered again.
        case unconfirmed
        /// The workspace refused it, with its own message.
        case refused(String)
    }

    /// How an ask that was on screen left it.
    public struct Ending: Sendable, Equatable {
        public enum How: Sendable, Equatable {
            /// This phone's answer.
            case answeredHere
            /// Someone answered it on another device.
            case answeredElsewhere
            /// This phone's answer came after its end.
            case tooLate
            /// It is over, and the workspace doesn't say how: its turn ended, or, for an approval, someone answered.
            case ended
        }

        public let ask: LiveAsk
        public let how: How

        public let replyID: String?

        public init(ask: LiveAsk, how: How, replyID: String? = nil) {
            self.ask = ask
            self.how = how
            self.replyID = replyID
        }
    }

    public let chatId: String
    public let agentId: String
    public private(set) var ready = false
    /// What waits, the ones that hold the agent up first, each kind oldest first.
    public private(set) var asks: [LiveAsk] = []
    public private(set) var answers: [String: AnswerState] = [:]
    /// The open session's own name, once the workspace has it.
    public private(set) var executionId: String?
    public private(set) var actingUserId: String?
    public private(set) var canCompact: Bool?
    /// Frame id → the ask it answers.
    private var inFlight: [String: String] = [:]
    /// Asks whose end arrived while this phone's answer was still out: what comes back for it says whose answer won.
    private var closing: [String: Closing] = [:]
    /// Asks this phone answered and the workspace took.
    private var taken: [String: String] = [:]
    /// Asks whose answer was out when the last socket closed: back again, they say that it didn't arrive.
    private var interrupted: Set<String>
    private var ended: [Ending] = []
    public private(set) var replyIDs: [String: Set<String>]
    private var turnEnded = false

    public func canAnswer(_ ask: LiveAsk, as user: String) -> Bool {
        let execution: String, actor: String?
        switch ask {
        case .question(let q): (execution, actor) = (q.executionId, q.actingUserId)
        case .approval(let a): (execution, actor) = (a.executionId, a.actingUserId)
        }
        guard executionId == execution, !turnEnded, actingUserId == nil || actingUserId == user else { return false }
        return (actor ?? actingUserId) == user
    }

    private struct Closing: Sendable, Equatable {
        let ask: LiveAsk
        /// Someone answered it, rather than its turn ending.
        let answered: Bool
    }

    public init(chatId: String, agentId: String, interrupted: Set<String> = [], replyIDs: [String: Set<String>] = [:]) {
        self.chatId = chatId
        self.agentId = agentId
        self.interrupted = interrupted
        self.replyIDs = replyIDs
    }

    /// Answers that are out with no word yet, for the next socket.
    public var outstanding: Set<String> {
        interrupted.union(inFlight.values).union(closing.values.map(\.ask.id))
            .union(answers.filter { $0.value == .unconfirmed }.keys).subtracting(taken.keys)
    }

    /// The card can leave before the receipt arrives. A disconnect must still recover its draft.
    public var awaitingReceipt: [LiveAsk] { closing.values.map(\.ask) }

    /// What ended since the last call.
    public mutating func takeEndings() -> [Ending] {
        defer { ended = [] }
        return ended
    }

    /// Frames to send in reply, in order.
    public mutating func receive(_ frame: BridgeServerFrame) -> [BridgeClientFrame] {
        switch frame {
        case .ready:
            guard !ready else { return [] }
            ready = true
            return [.connected, .load(agentId: agentId, chatId: chatId)]
        case let .loaded(executionId, user, canCompact):
            self.executionId = executionId
            self.canCompact = canCompact
            actingUserId = user
            turnEnded = false
        case let .turn(chat, execution, user):
            guard chat == chatId, execution == executionId else { return [] }
            actingUserId = user
            turnEnded = user == nil
        case .ask(let ask):
            guard Self.chat(of: ask) == chatId else { return [] }
            if let index = asks.firstIndex(where: { $0.id == ask.id }) {
                asks[index] = ask
            } else {
                asks.insert(ask, at: asks.firstIndex { $0.rank > ask.rank } ?? asks.endIndex)
            }
            if interrupted.remove(ask.id) != nil, answers[ask.id] == nil { answers[ask.id] = .unconfirmed }
        case let .settled(chat, askID, outcome, result):
            guard chat == nil || chat == chatId else { return [] }
            interrupted.remove(askID)
            let replies = replyIDs.removeValue(forKey: askID) ?? []
            let open = inFlight.filter { $0.value == askID }.map(\.key)
            if let ask = asks.first(where: { $0.id == askID }) {
                let answered = outcome == .answered || outcome == .declined
                if let result, result.reason != "answered" || result.replyId != nil || replies.isEmpty {
                    if answers[askID] != .expired { ended.append(Ending(ask: ask, how: result.ending(replies: replies), replyID: result.replyId)) }
                } else if let winner = taken[askID] {
                    ended.append(Ending(ask: ask, how: .answeredHere, replyID: winner))
                } else if let request = open.first {
                    closing[request] = Closing(ask: ask, answered: answered)
                } else if answers[askID] != .expired {
                    let elsewhere = answered && answers[askID] != .unconfirmed
                    ended.append(Ending(ask: ask, how: elsewhere ? .answeredElsewhere : .ended))
                }
            }
            asks.removeAll { $0.id == askID }
            answers[askID] = nil
            taken[askID] = nil
            for request in open { inFlight[request] = nil }
        case .accepted(let requestId):
            // Taken: the settled frame that follows removes the card.
            if let closed = closing.removeValue(forKey: requestId) {
                ended.append(Ending(ask: closed.ask, how: .answeredHere, replyID: requestId))
            } else if let askID = inFlight.removeValue(forKey: requestId) {
                taken[askID] = requestId
            }
        case let .failed(requestId, code, message):
            guard let requestId else { return [] }
            if let closed = closing.removeValue(forKey: requestId) {
                ended.append(Ending(ask: closed.ask, how: closed.answered ? .answeredElsewhere : .tooLate))
                return []
            }
            guard let askID = inFlight.removeValue(forKey: requestId) else { return [] }
            guard code == "session-expired" else { answers[askID] = .refused(message); return [] }
            answers[askID] = .expired
            if let ask = asks.first(where: { $0.id == askID }) { ended.append(Ending(ask: ask, how: .tooLate)) }
        case .rejected, .ignored:
            break
        }
        return []
    }

    /// Records an answer leaving under `requestId`; nil when that ask isn't waiting or an answer is already on its way.
    public mutating func send(_ frame: BridgeClientFrame, requestId: String) -> BridgeClientFrame? {
        guard let askID = frame.askID, ready, asks.contains(where: { $0.id == askID }), answers[askID] != .sending
        else { return nil }
        answers[askID] = .sending
        inFlight[requestId] = askID
        replyIDs[askID, default: []].insert(requestId)
        return frame
    }

    /// No word within the answer timeout: the card can be answered again.
    public mutating func timedOut(_ requestId: String) {
        if let closed = closing.removeValue(forKey: requestId) {
            ended.append(Ending(ask: closed.ask, how: .ended))
            return
        }
        guard let askID = inFlight.removeValue(forKey: requestId), answers[askID] == .sending else { return }
        answers[askID] = .unconfirmed
    }

    /// The socket closed: nothing is waiting on it any more.
    public mutating func reset() {
        interrupted = outstanding
        ready = false
        asks = []
        answers = [:]
        inFlight = [:]
        closing = [:]
        taken = [:]
        executionId = nil
        canCompact = nil
        actingUserId = nil
        turnEnded = false
    }

    private static func chat(of ask: LiveAsk) -> String {
        switch ask {
        case .question(let question): question.chatId
        case .approval(let approval): approval.chatId
        }
    }
}

extension BridgeClientFrame {
    public var askID: String? { ask?.id }

    public var ask: LiveAsk? {
        switch self {
        case .approve(let approval, _): .approval(approval)
        case .answer(let question, _), .decline(let question), .dismiss(let question): .question(question)
        case .connected, .load, .compact: nil
        }
    }
}
