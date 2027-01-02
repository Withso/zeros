import Foundation

struct RemoteIdentity: Equatable, Sendable {
    let profileID: String
    let controllerID: String
    let grantEpoch: Int
    let bootID: String

    init(profileID: String, controllerID: String, grantEpoch: Int, bootID: String) throws {
        guard [profileID, controllerID, bootID].allSatisfy(RemoteScope.validID), (1...remoteMaxInt).contains(grantEpoch) else {
            throw RemoteError.invalid
        }
        self.profileID = profileID
        self.controllerID = controllerID
        self.grantEpoch = grantEpoch
        self.bootID = bootID
    }

    func sequence(_ cursor: CloudJSONValue, hostID: String) throws -> Int {
        let fields = try cursor.fields("hostId profileId controllerId grantEpoch bootId sequence")
        guard fields["hostId"] == .string(hostID), fields["profileId"] == .string(profileID),
              fields["controllerId"] == .string(controllerID), fields["bootId"] == .string(bootID),
              try fields.int("grantEpoch") == grantEpoch else { throw RemoteError.stale }
        return try fields.int("sequence")
    }
}

enum RemotePush: Sendable {
    enum Other: String, Sendable { case grant, access, handout, preview }
    case promptPending
    /// An answer whose reader has left.
    case late
    case prompt(RemotePrompt)
    case event(CloudJSONValue, sequence: Int)
    case other(Other)
}

enum RemoteAnswer: Sendable {
    enum Decision: String, Sendable { case allow, deny }

    struct Selection: Sendable {
        let choices: [Int]
        var text: String? = nil
    }

    case decision(Decision)
    case option(String)
    case text(String)
    case answers([Selection])
}

struct RemotePrompt: Equatable, Sendable {
    private let identity: RemoteIdentity
    let scope: RemoteScope
    let event: CloudJSONValue
    let id: String
    let turnID: String
    let resolverEpoch: Int
    let expiresAt: Int

    var target: CloudJSONValue {
        ["destination": ["hostId": .string(scope.hostID), "workspaceId": .string(scope.workspaceID)],
         "requestId": .string(id), "turnId": .string(turnID), "resolverEpoch": .integer(Int64(resolverEpoch)),
         "kind": event["kind"] ?? .null]
    }

    /// The whole message that gives this answer.
    func message(_ id: String, _ response: CloudJSONValue) -> CloudJSONValue {
        let principal: CloudJSONValue = ["hostId": .string(scope.hostID), "profileId": .string(identity.profileID),
            "controllerId": .string(identity.controllerID), "grantEpoch": .integer(Int64(identity.grantEpoch))]
        return ["type": "answer", "id": .string(id), "request": ["principal": principal, "answer": target, "response": response]]
    }

    init(scope: RemoteScope, identity: RemoteIdentity, event: CloudJSONValue) throws {
        let base = "kind workspaceId chatId turnId requestId resolverEpoch expiresAt "
        let fields: RemoteFields
        switch event["kind"] {
        case "permission":
            fields = try event.fields(base + "title options")
            _ = try fields.text("title", min: 0, max: 4096)
            if fields["options"] != nil {
                let options = try fields.list("options", max: 8)
                var seen = Set<String>()
                guard !options.isEmpty else { throw RemoteError.invalid }
                for option in options {
                    let item = try option.fields("optionId name kind")
                    try item.one("kind", "allow_once reject_once allow_always allow_always_project reject_always")
                    _ = try item.text("name", max: 256)
                    guard try seen.insert(item.nativeID("optionId")).inserted else { throw RemoteError.invalid }
                }
            }
        case "question":
            fields = try event.fields(base + "prompt questions")
            _ = try fields.text("prompt", min: 0, max: 16_384)
            if fields["questions"] != nil {
                let questions = try fields.list("questions", max: 4)
                guard !questions.isEmpty else { throw RemoteError.invalid }
                for question in questions {
                    let item = try question.fields("prompt several other choices")
                    _ = try item.text("prompt", min: 0, max: 4096)
                    guard item["several"]?.bool != nil, item["other"]?.bool != nil else { throw RemoteError.invalid }
                    for choice in try item.list("choices", max: 4) {
                        let value = try choice.fields("label description")
                        _ = try value.text("label", max: 256)
                        if value["description"] != nil { _ = try value.text("description", min: 0) }
                    }
                }
            }
        default: throw RemoteError.invalid
        }
        self.scope = scope
        self.identity = identity
        self.event = event
        id = try fields.id("requestId")
        turnID = try fields.id("turnId")
        resolverEpoch = try fields.int("resolverEpoch", in: 1...remoteMaxInt)
        expiresAt = try fields.int("expiresAt")
    }

    func validate(_ response: RemoteAnswer, capabilities: RemoteCapabilities) throws -> CloudJSONValue {
        switch response {
        case .option(let id):
            guard event["kind"] == "permission", capabilities.permissionOptions,
                  event["options"]?.array?.contains(where: { $0["optionId"]?.string?.utf8.elementsEqual(id.utf8) == true }) == true else { throw RemoteError.invalid }
            return ["optionId": .string(id)]
        case .decision(let decision):
            guard event["kind"] == "permission", event["options"] == nil else { throw RemoteError.invalid }
            return ["decision": .string(decision.rawValue)]
        case .text(let text):
            guard event["kind"] == "question", event["questions"] == nil, text.utf16.count <= 4096 else { throw RemoteError.invalid }
            return ["text": .string(text)]
        case .answers(let answers):
            guard event["kind"] == "question", capabilities.questions, let questions = event["questions"]?.array, questions.count == answers.count else {
                throw RemoteError.invalid
            }
            return ["answers": .array(try zip(questions, answers).map {
                try Self.selection($0, $1, notes: capabilities.questionNotes)
            })]
        }
    }

    private static func selection(_ question: CloudJSONValue, _ answer: RemoteAnswer.Selection, notes: Bool) throws -> CloudJSONValue {
        let choices = answer.choices
        let several = question["several"] == true
        guard let offered = question["choices"]?.array, choices.count <= offered.count,
              Set(choices).count == choices.count, choices.allSatisfy(offered.indices.contains),
              !choices.isEmpty || answer.text != nil, several || choices.count <= 1 else { throw RemoteError.invalid }
        var fields: RemoteFields = ["choices": .array(choices.map { .integer(Int64($0)) })]
        if let text = answer.text {
            let prefix = !several ? choices.compactMap { offered[$0]["label"]?.string }.map { $0 + ", " }.joined() : ""
            guard question["other"] == true, !text.allSatisfy(\.isWhitespace), (prefix + text).utf16.count <= 4096 else {
                throw RemoteError.invalid
            }
            if !notes, !several, !choices.isEmpty {
                return ["choices": [], "text": .string(prefix + text)]
            }
            fields["text"] = .string(text)
        }
        return .object(fields)
    }
}
