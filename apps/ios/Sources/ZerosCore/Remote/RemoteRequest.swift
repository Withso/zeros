import Foundation

enum RemoteOperation: String, CaseIterable, Sendable {
    case workspaces = "workspace.list", workspace = "workspace.get", chats = "chats.list", queue = "chats.queue"
    case attachments = "chats.attachments", attachment = "chats.attachment"
    case status = "git.status", counts = "git.changeCounts", lines = "git.changeLineCounts", diff = "git.diff"
    case upsert = "chats.upsert", attach = "chats.attach", detach = "chats.detach"
    case prompt = "AGENT_PROMPT", cancel = "AGENT_CANCEL", unqueue = "AGENT_UNQUEUE", resume = "AGENT_RESUME_QUEUE"
    case window = "messages.window", search = "messages.search", agent = "chats.agent", agents = "agents.list", steer = "AGENT_STEER"
    case history = "chats.history", changes = "chats.historyChanges"

    var requiresAuthority: Bool {
        switch self {
        case .queue, .attachments, .attachment, .attach, .detach, .unqueue, .resume, .steer: true
        default: false
        }
    }

    var type: RemoteCall.Kind {
        switch self {
        case .upsert, .attach, .detach, .prompt, .cancel, .unqueue, .resume, .steer: .operate
        default: .read
        }
    }
}

/// Only this initializer can construct operation parameters. Answers have a separate pending prompt.
struct RemoteRequest: Sendable {
    let operation: RemoteOperation
    let params: RemoteFields
    let revision: Int

    /// A computer takes a message with its own settings or files only where the connection agreed on `authority`.
    var hasOwnSettings: Bool {
        operation == .prompt && ["modeId", "modelId", "effort", "speed", "attachments"].contains { params[$0] != nil }
    }

    init(operation name: String, params value: CloudJSONValue) throws {
        guard let operation = RemoteOperation(rawValue: name) else { throw RemoteError.unavailable }
        self.operation = operation
        let fields: RemoteFields
        var revision = 1
        switch operation {
        case .workspaces:
            fields = try value.fields("archived")
            if fields["archived"] != nil {
                guard fields["archived"] == true else { throw RemoteError.invalid }
                revision = 2
            }
        case .workspace, .chats, .counts, .lines: fields = try value.fields("")
        case .queue:
            fields = try value.chatFields("includeChoice includeEffort includeReason whole")
            for (index, key) in ["includeChoice", "includeEffort", "includeReason", "whole"].enumerated() where fields[key] != nil {
                if key == "whole" { _ = try fields.id(key) }
                else if fields[key] != true { throw RemoteError.invalid }
                revision = index + 2
            }
        case .attachments:
            fields = try value.fields("operationIds")
            try fields.ids("operationIds")
        case .attachment:
            fields = try value.fields("attachmentId offset maxBytes")
            _ = try fields.id("attachmentId")
            _ = try fields.int("offset", in: 0...100_000_000)
            _ = try fields.int("maxBytes", in: 1...2_097_152)
        case .status:
            fields = try value.fields("offset limit includeFirstPush includeOperation includeUntracked")
            if fields["offset"] != nil { _ = try fields.int("offset", in: 0...1_000_000) }
            if fields["limit"] != nil { _ = try fields.int("limit", in: 1...200) }
            if fields["includeFirstPush"] != nil, fields["includeFirstPush"] != false { throw RemoteError.invalid }
            for key in ["includeOperation", "includeUntracked"] where fields[key] != nil && fields[key] != true { throw RemoteError.invalid }
            if !fields.isEmpty { revision = 3 }
        case .diff:
            fields = try value.fields("path")
            if fields["path"] != nil {
                try fields.checkoutPath()
                revision = 2
            }
        case .upsert:
            fields = try value.fields("chat")
            guard let chat = fields["chat"] else { throw RemoteError.invalid }
            let nested = try chat.chatFields("title agentId")
            if nested["title"] != nil { _ = try nested.text("title", min: 0, max: 512) }
            if nested["agentId"] != nil { try nested.one("agentId", "fixture claude codex opencode antigravity cursor") }
        case .attach:
            fields = try value.fields("attachmentId name mimeType size digest offset encoding base64")
            try fields.piece()
        case .detach:
            fields = try value.fields("attachmentId")
            _ = try fields.id("attachmentId")
        case .prompt, .steer:
            fields = try value.chatFields(operation == .prompt
                ? "prompt modelId effort speed replaces attachments" : "prompt turnId modelId effort speed replaces attachments")
            let steer = operation == .steer
            if steer { _ = try fields.id("turnId") }
            let text = try fields.text("prompt", min: 0, max: 100_000)
            guard text.utf8.count <= 100_000 else { throw RemoteError.invalid }
            for key in ["modelId", "effort"] where fields[key] != nil && fields[key] != .null { _ = try fields.nativeID(key) }
            if fields["speed"] != nil { try fields.one("speed", "off fast ultrafast") }
            if !steer, fields["modelId"] != nil { revision = 2 }
            if !steer, fields["effort"] != nil || fields["speed"] != nil { revision = 3 }
            if fields["replaces"] != nil {
                _ = try fields.id("replaces")
                revision = steer ? 2 : 4
            }
            if fields["attachments"] != nil {
                try fields.ids("attachments")
                revision = steer ? 3 : 6
            }
            guard !text.isEmpty || fields["attachments"] != nil || (steer && fields["replaces"] != nil) else { throw RemoteError.invalid }
        case .cancel:
            fields = try value.chatFields("turnId before")
            _ = try fields.id("turnId")
            if fields["before"] != nil {
                try fields.ids("before", max: 32)
                revision = 2
            }
        case .unqueue:
            fields = try value.chatFields("operationId hold")
            _ = try fields.id("operationId")
            if fields["hold"] != nil {
                guard fields["hold"]?.bool != nil else { throw RemoteError.invalid }
                revision = 2
            }
        case .resume: fields = try value.chatFields("")
        case .window, .history:
            fields = try value.chatFields(operation == .window ? "limit before" : "limit beforeMsgId")
            if operation == .history || fields["limit"] != nil { _ = try fields.int("limit", in: 1...200) }
            if fields["before"] != nil { _ = try fields.int("before", in: 1...remoteMaxInt) }
            if fields["beforeMsgId"] != nil { _ = try fields.text("beforeMsgId") }
        case .changes:
            fields = try value.chatFields("since")
            _ = try fields.cursor("since")
        case .search:
            fields = try value.fields("query limit")
            let query = try fields.text("query", max: 4096)
            guard !query.contains("\0"), (1...64).contains(query.split(whereSeparator: \.isWhitespace).count) else { throw RemoteError.invalid }
            if fields["limit"] != nil { _ = try fields.int("limit", in: 1...100) }
        case .agent:
            fields = try value.chatFields("includeCompaction")
            if fields["includeCompaction"] != nil {
                guard fields["includeCompaction"] == true else { throw RemoteError.invalid }
                revision = 2
            }
        case .agents:
            fields = try value.fields("refresh models speeds coming")
            for key in ["refresh", "models"] where fields[key] != nil && fields[key]?.bool == nil { throw RemoteError.invalid }
            for key in ["speeds", "coming"] where fields[key] != nil {
                guard fields[key] == true else { throw RemoteError.invalid }
                revision = key == "coming" ? 3 : 2
            }
        }
        params = fields
        self.revision = revision
    }
}

private extension CloudJSONValue {
    func chatFields(_ allowed: String) throws -> RemoteFields {
        let result = try fields("chatId " + allowed)
        _ = try result.id("chatId")
        return result
    }
}

extension Dictionary where Key == String, Value == CloudJSONValue {
    func nativeID(_ key: String) throws -> String {
        let id = try text(key, max: 128)
        guard id.utf8.allSatisfy({ (33...126).contains($0) }) else { throw RemoteError.invalid }
        return id
    }

    fileprivate func ids(_ key: String, max: Int = 50) throws {
        let ids = try list(key, max: max)
        let strings = ids.compactMap(\.string)
        guard !ids.isEmpty, Set(strings).count == ids.count, strings.allSatisfy(RemoteScope.validID) else { throw RemoteError.invalid }
    }

    fileprivate func checkoutPath() throws {
        let path = try text("path", max: 2048)
        guard !path.contains("\\"), !path.contains(":"), path.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw RemoteError.invalid
        }
        for part in path.lowercased().split(separator: "/", omittingEmptySubsequences: false) {
            guard !part.isEmpty, !part.hasSuffix("."), !part.hasSuffix(" "),
                  part.wholeMatch(of: #/(?:\.git|\.zeros|git~[0-9]+)/#) == nil,
                  part.prefixMatch(of: #/(?:aux|nul|con|prn|com[1-9]|lpt[1-9])(?:\.|$)/#) == nil else { throw RemoteError.invalid }
        }
    }

    fileprivate func piece() throws {
        _ = try id("attachmentId")
        let size = try int("size", in: 0...100_000_000)
        let offset = try int("offset", in: 0...size)
        let name = try text("name", max: 255), mime = try text("mimeType", max: 128)
        let data = try text("base64", min: 0, max: 2_796_204)
        guard ![".", ".."].contains(name), !name.contains("/"), !name.contains("\\"),
              name.unicodeScalars.allSatisfy({ ![.control, .format, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory) }),
              mime.wholeMatch(of: #/[a-zA-Z0-9_.+\-]+\/[a-zA-Z0-9_.+\-]+/#) != nil,
              AttachmentPolicy.verdict(name: name, mimeType: mime, size: size) == .allowed,
              try text("digest").wholeMatch(of: #/[0-9a-f]{64}/#) != nil, self["encoding"] == "base64",
              let bytes = Data(base64Encoded: data), bytes.count <= Swift.min(2_097_152, size - offset),
              bytes.base64EncodedString() == data else { throw RemoteError.invalid }
    }
}
