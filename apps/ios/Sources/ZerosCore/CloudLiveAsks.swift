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
    /// Without this the control plane refuses to connect a client to a workspace that holds several repositories.
    public static let connectFeatures = "workspace-title-code-points, workspace-repositories-v1"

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
    }

    /// The question id the answer names.
    public let id: String
    public let chatId: String
    public let executionId: String
    public let nativeRequestId: String
    /// False: the agent goes on without waiting, and the Mac sends the answer again as the next message. The phone
    /// shows such a question but leaves the answer to the Mac.
    public let blocking: Bool
    public let items: [Item]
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
    }

    /// The permission id the answer names.
    public let id: String
    public let chatId: String
    public let executionId: String
    public let title: String
    /// What exactly would run: the command, or the file or target the tool names.
    public let detail: String?
    /// The detail is a shell command.
    public let isCommand: Bool
    /// What the agent says the call will do, when it says.
    public let summary: String?
    public let options: [Option]

    public var allowOnce: Option? { options.first { $0.kind == .allowOnce } }
    public var deny: Option? { options.first { $0.kind == .rejectOnce } }
    /// Choices that change what the agent may do from now on: allow for the chat or the workspace, remember a command
    /// rule, allow or block a host. Each means only what the provider names it, so each keeps that name.
    public var lasting: [Option] {
        options.filter { [.allowAlways, .allowAlwaysProject, .rejectAlways].contains($0.kind) }
    }
    /// A provider's own options of no kind the card knows, offered as it names them when there is nothing else.
    public var unknown: [Option] { allowOnce == nil && deny == nil && lasting.isEmpty ? options : [] }
}

public enum LiveAsk: Sendable, Equatable, Identifiable {
    case question(LiveQuestion), approval(LiveApproval)

    public var id: String {
        switch self {
        case .question(let question): "q:" + question.id
        case .approval(let approval): "p:" + approval.id
        }
    }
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

/// What the workspace sends that the phone acts on. Every other frame is ignored.
public enum BridgeServerFrame: Sendable, Equatable {
    case ready(capabilities: [String])
    case rejected
    case loaded
    case ask(LiveAsk)
    case settled(chatId: String?, askID: String)
    case accepted(requestId: String)
    case failed(requestId: String?, code: String, message: String)
    case ignored

    private struct Envelope: Decodable { let type: String }
    private struct Ready: Decodable { let capabilities: [String]? }
    private struct QuestionFrame: Decodable {
        let chatId: String
        let questionId: String
        let request: Request
        struct Request: Decodable {
            let sessionId: String
            let executionId: String?
            let questionId: String
            let nativeRequestId: String
            let blocking: Bool
            let questions: [Spec]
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
        }
    }
    private struct PermissionFrame: Decodable {
        let chatId: String
        let permissionId: String
        let request: Request
        struct Request: Decodable {
            let sessionId: String
            let executionId: String?
            let toolCall: ToolCall
            let options: [PermissionOption]
            let autoResolution: String?
            let title: String?
        }
        struct ToolCall: Decodable {
            let title: String
            let rawInput: CloudJSONValue?
        }
        struct PermissionOption: Decodable {
            let optionId: String
            let name: String
            let kind: String
        }
    }
    private struct QuestionSettled: Decodable { let chatId: String?; let questionId: String }
    private struct PermissionSettled: Decodable { let chatId: String?; let permissionId: String }
    private struct Accepted: Decodable { let requestId: String }
    private struct Failure: Decodable { let requestId: String?; let code: String; let message: String }

    /// Throws for a known frame that doesn't match its shape.
    public static func parse(_ data: Data) throws -> Self {
        let decoder = JSONDecoder()
        switch try decoder.decode(Envelope.self, from: data).type {
        case "ENGINE_READY": return .ready(capabilities: try decoder.decode(Ready.self, from: data).capabilities ?? [])
        case "CONNECTION_REJECTED": return .rejected
        case "AGENT_SESSION_LOADED": return .loaded
        case "AGENT_QUESTION_REQUEST":
            let frame = try decoder.decode(QuestionFrame.self, from: data)
            let request = frame.request
            // Each question needs its own id: the answer names them, and the workspace takes one answer per id.
            guard request.questionId == frame.questionId, !request.questions.isEmpty,
                  Set(request.questions.map(\.id)).count == request.questions.count else { return .ignored }
            let items = request.questions.map { spec in
                LiveQuestion.Item(id: spec.id, prompt: spec.prompt, header: spec.header, multiSelect: spec.multiSelect ?? false,
                                  allowOther: spec.allowOther, secret: spec.secret ?? false, options: spec.options,
                                  defaults: spec.defaultOptionIds ?? [])
            }
            return .ask(.question(LiveQuestion(id: frame.questionId, chatId: frame.chatId,
                                               executionId: request.executionId ?? request.sessionId,
                                               nativeRequestId: request.nativeRequestId, blocking: request.blocking,
                                               items: items)))
        case "AGENT_PERMISSION_REQUEST":
            let frame = try decoder.decode(PermissionFrame.self, from: data)
            let request = frame.request
            // Already decided without you: nothing to show and nothing to send.
            guard request.autoResolution == nil, !request.options.isEmpty else { return .ignored }
            let options = request.options.map {
                LiveApproval.Option(id: $0.optionId, name: $0.name, kind: LiveApproval.Kind(rawValue: $0.kind))
            }
            return .ask(.approval(LiveApproval(id: frame.permissionId, chatId: frame.chatId,
                                               executionId: request.executionId ?? request.sessionId,
                                               title: request.title ?? request.toolCall.title,
                                               detail: Self.detail(request.toolCall.rawInput),
                                               isCommand: Self.command(request.toolCall.rawInput),
                                               summary: Self.summary(request.toolCall.rawInput), options: options)))
        case "AGENT_QUESTION_SETTLED":
            let frame = try decoder.decode(QuestionSettled.self, from: data)
            return .settled(chatId: frame.chatId, askID: "q:" + frame.questionId)
        case "AGENT_PERMISSION_SETTLED":
            let frame = try decoder.decode(PermissionSettled.self, from: data)
            return .settled(chatId: frame.chatId, askID: "p:" + frame.permissionId)
        case "WORKSPACE_RESPONSE": return .accepted(requestId: try decoder.decode(Accepted.self, from: data).requestId)
        case "AGENT_ERROR":
            let frame = try decoder.decode(Failure.self, from: data)
            return .failed(requestId: frame.requestId, code: frame.code, message: frame.message)
        default: return .ignored
        }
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

    public func encoded(id: String, at date: Date) -> String {
        var frame: [String: Any] = ["id": id, "source": "browser",
                                    "timestamp": Int((date.timeIntervalSince1970 * 1000).rounded(.down))]
        switch self {
        case .connected:
            frame["type"] = "CONNECTED"
            frame["protocolVersion"] = CloudBridge.protocolVersion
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
        case let .decline(question):
            frame["type"] = "AGENT_QUESTION_RESPONSE"
            frame["chatId"] = question.chatId
            frame["executionId"] = question.executionId
            frame["questionId"] = question.id
            frame["nativeRequestId"] = question.nativeRequestId
            frame["response"] = ["outcome": ["outcome": "declined"]]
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

    public let chatId: String
    public let agentId: String
    public private(set) var ready = false
    public private(set) var asks: [LiveAsk] = []
    public private(set) var answers: [String: AnswerState] = [:]
    /// Frame id → the ask it answers.
    private var inFlight: [String: String] = [:]

    public init(chatId: String, agentId: String) {
        self.chatId = chatId
        self.agentId = agentId
    }

    /// Frames to send in reply, in order.
    public mutating func receive(_ frame: BridgeServerFrame) -> [BridgeClientFrame] {
        switch frame {
        case .ready:
            guard !ready else { return [] }
            ready = true
            return [.connected, .load(agentId: agentId, chatId: chatId)]
        case .ask(let ask):
            guard Self.chat(of: ask) == chatId else { return [] }
            if let index = asks.firstIndex(where: { $0.id == ask.id }) { asks[index] = ask } else { asks.append(ask) }
        case let .settled(chat, askID):
            guard chat == nil || chat == chatId else { return [] }
            asks.removeAll { $0.id == askID }
            answers[askID] = nil
            inFlight = inFlight.filter { $0.value != askID }
        case .accepted(let requestId):
            // Taken: the settled frame that follows removes the card.
            inFlight[requestId] = nil
        case let .failed(requestId, code, message):
            guard let requestId, let askID = inFlight.removeValue(forKey: requestId) else { return [] }
            answers[askID] = code == "session-expired" ? .expired : .refused(message)
        case .rejected, .loaded, .ignored:
            break
        }
        return []
    }

    /// Records an answer leaving under `requestId`; nil when that ask isn't waiting or an answer is already on its way.
    public mutating func send(_ frame: BridgeClientFrame, requestId: String) -> BridgeClientFrame? {
        let askID: String
        switch frame {
        case .approve(let approval, _): askID = "p:" + approval.id
        case .answer(let question, _), .decline(let question):
            // The Mac also sends a non-blocking answer as the next message; the phone can't, so it doesn't answer one.
            guard question.blocking else { return nil }
            askID = "q:" + question.id
        case .connected, .load: return nil
        }
        guard ready, asks.contains(where: { $0.id == askID }), answers[askID] != .sending else { return nil }
        answers[askID] = .sending
        inFlight[requestId] = askID
        return frame
    }

    /// No word within the answer timeout: the card can be answered again.
    public mutating func timedOut(_ requestId: String) {
        guard let askID = inFlight.removeValue(forKey: requestId), answers[askID] == .sending else { return }
        answers[askID] = .unconfirmed
    }

    /// The socket closed: nothing is waiting on it any more.
    public mutating func reset() {
        ready = false
        asks = []
        answers = [:]
        inFlight = [:]
    }

    private static func chat(of ask: LiveAsk) -> String {
        switch ask {
        case .question(let question): question.chatId
        case .approval(let approval): approval.chatId
        }
    }
}
