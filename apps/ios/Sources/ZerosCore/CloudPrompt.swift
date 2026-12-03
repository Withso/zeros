import Foundation

public enum CloudPromptAudience: String, Codable, Sendable {
    case user
    case assistant
}

public struct CloudPromptAnnotations: Codable, Sendable {
    public let audience: [CloudPromptAudience]?
    public let lastModified: String?
    public let priority: Double?

    public init(audience: [CloudPromptAudience]? = nil, lastModified: String? = nil, priority: Double? = nil) {
        self.audience = audience
        self.lastModified = lastModified
        self.priority = priority
    }
}

public enum CloudPromptResource: Codable, Sendable {
    case text(uri: String, text: String, mimeType: String?)
    case blob(uri: String, blob: String, mimeType: String?)

    private enum CodingKeys: String, CodingKey {
        case uri
        case text
        case blob
        case mimeType
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let uri = try container.decode(String.self, forKey: .uri)
        let mimeType = try container.decodeIfPresent(String.self, forKey: .mimeType)
        if container.contains(.text) {
            guard !container.contains(.blob) else {
                throw DecodingError.dataCorruptedError(forKey: .blob, in: container, debugDescription: "Resource cannot contain text and blob")
            }
            self = .text(uri: uri, text: try container.decode(String.self, forKey: .text), mimeType: mimeType)
        } else {
            self = .blob(uri: uri, blob: try container.decode(String.self, forKey: .blob), mimeType: mimeType)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let uri, let text, let mimeType):
            try container.encode(uri, forKey: .uri)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(mimeType, forKey: .mimeType)
        case .blob(let uri, let blob, let mimeType):
            try container.encode(uri, forKey: .uri)
            try container.encode(blob, forKey: .blob)
            try container.encodeIfPresent(mimeType, forKey: .mimeType)
        }
    }
}

public enum CloudPromptContent: Codable, Sendable {
    case text(text: String, annotations: CloudPromptAnnotations?)
    case image(data: String, mimeType: String, uri: String?, annotations: CloudPromptAnnotations?)
    case audio(data: String, mimeType: String, annotations: CloudPromptAnnotations?)
    case resourceLink(uri: String, name: String, description: String?, mimeType: String?, size: Double?, title: String?, annotations: CloudPromptAnnotations?)
    case resource(resource: CloudPromptResource, annotations: CloudPromptAnnotations?)

    private enum Kind: String, Codable {
        case text
        case image
        case audio
        case resourceLink = "resource_link"
        case resource
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case text
        case data
        case mimeType
        case uri
        case name
        case description
        case size
        case title
        case resource
        case annotations
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let annotations = try container.decodeIfPresent(CloudPromptAnnotations.self, forKey: .annotations)
        switch try container.decode(Kind.self, forKey: .type) {
        case .text:
            self = .text(text: try container.decode(String.self, forKey: .text), annotations: annotations)
        case .image:
            self = .image(data: try container.decode(String.self, forKey: .data),
                          mimeType: try container.decode(String.self, forKey: .mimeType),
                          uri: try container.decodeIfPresent(String.self, forKey: .uri), annotations: annotations)
        case .audio:
            self = .audio(data: try container.decode(String.self, forKey: .data),
                          mimeType: try container.decode(String.self, forKey: .mimeType), annotations: annotations)
        case .resourceLink:
            self = .resourceLink(uri: try container.decode(String.self, forKey: .uri),
                                 name: try container.decode(String.self, forKey: .name),
                                 description: try container.decodeIfPresent(String.self, forKey: .description),
                                 mimeType: try container.decodeIfPresent(String.self, forKey: .mimeType),
                                 size: try container.decodeIfPresent(Double.self, forKey: .size),
                                 title: try container.decodeIfPresent(String.self, forKey: .title), annotations: annotations)
        case .resource:
            self = .resource(resource: try container.decode(CloudPromptResource.self, forKey: .resource), annotations: annotations)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text, let annotations):
            try container.encode(Kind.text, forKey: .type)
            try container.encode(text, forKey: .text)
            try container.encodeIfPresent(annotations, forKey: .annotations)
        case .image(let data, let mimeType, let uri, let annotations):
            try container.encode(Kind.image, forKey: .type)
            try container.encode(data, forKey: .data)
            try container.encode(mimeType, forKey: .mimeType)
            try container.encodeIfPresent(uri, forKey: .uri)
            try container.encodeIfPresent(annotations, forKey: .annotations)
        case .audio(let data, let mimeType, let annotations):
            try container.encode(Kind.audio, forKey: .type)
            try container.encode(data, forKey: .data)
            try container.encode(mimeType, forKey: .mimeType)
            try container.encodeIfPresent(annotations, forKey: .annotations)
        case .resourceLink(let uri, let name, let description, let mimeType, let size, let title, let annotations):
            try container.encode(Kind.resourceLink, forKey: .type)
            try container.encode(uri, forKey: .uri)
            try container.encode(name, forKey: .name)
            try container.encodeIfPresent(description, forKey: .description)
            try container.encodeIfPresent(mimeType, forKey: .mimeType)
            try container.encodeIfPresent(size, forKey: .size)
            try container.encodeIfPresent(title, forKey: .title)
            try container.encodeIfPresent(annotations, forKey: .annotations)
        case .resource(let resource, let annotations):
            try container.encode(Kind.resource, forKey: .type)
            try container.encode(resource, forKey: .resource)
            try container.encodeIfPresent(annotations, forKey: .annotations)
        }
    }
}

public struct CloudPromptAttachment: Codable, Sendable {
    public let name: String
    public let mimeType: String
    public let kind: CloudPromptAttachmentKind
    public let delivery: CloudPromptAttachmentDelivery?
    public let size: Double?
    public let thumbnailUri: String?
    public let diskPath: String?
    public let attachmentId: String?

    public init(name: String, mimeType: String, kind: CloudPromptAttachmentKind, delivery: CloudPromptAttachmentDelivery? = nil, size: Double? = nil,
                thumbnailUri: String? = nil, diskPath: String? = nil, attachmentId: String? = nil) {
        self.name = name
        self.mimeType = mimeType
        self.kind = kind
        self.delivery = delivery
        self.size = size
        self.thumbnailUri = thumbnailUri
        self.diskPath = diskPath
        self.attachmentId = attachmentId
    }
}

public enum CloudPromptAttachmentKind: String, Codable, Sendable {
    case image
    case text
    case file
}

public enum CloudPromptAttachmentDelivery: String, Codable, Sendable {
    case reference
}

public enum CloudPromptMentionKind: String, Codable, Sendable {
    case file
    case folder
    case selection
}

public enum CloudPromptSegment: Codable, Sendable {
    case text(String)
    case mention(label: String, path: String, kind: CloudPromptMentionKind)
    case attachment(CloudPromptAttachment, group: CloudPromptSegmentGroup?)

    private enum Kind: String, Codable {
        case text
        case mention
        case attachment
    }

    private enum CodingKeys: String, CodingKey {
        case type
        case text
        case label
        case path
        case kind
        case name
        case mimeType
        case delivery
        case size
        case thumbnailUri
        case diskPath
        case attachmentId
        case group
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(Kind.self, forKey: .type) {
        case .text:
            self = .text(try container.decode(String.self, forKey: .text))
        case .mention:
            self = .mention(label: try container.decode(String.self, forKey: .label),
                            path: try container.decode(String.self, forKey: .path),
                            kind: try container.decode(CloudPromptMentionKind.self, forKey: .kind))
        case .attachment:
            self = .attachment(try CloudPromptAttachment(from: decoder),
                               group: try container.decodeIfPresent(CloudPromptSegmentGroup.self, forKey: .group))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .text(let text):
            try container.encode(Kind.text, forKey: .type)
            try container.encode(text, forKey: .text)
        case .mention(let label, let path, let kind):
            try container.encode(Kind.mention, forKey: .type)
            try container.encode(label, forKey: .label)
            try container.encode(path, forKey: .path)
            try container.encode(kind, forKey: .kind)
        case .attachment(let attachment, let group):
            try container.encode(Kind.attachment, forKey: .type)
            try attachment.encode(to: encoder)
            try container.encodeIfPresent(group, forKey: .group)
        }
    }
}

public struct CloudPromptSegmentGroup: Codable, Sendable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct CloudPromptBubble: Codable, Sendable {
    public let retryText: String?
    public let displayText: String?
    public let autoAction: String?
    public let attachments: [CloudPromptAttachment]?
    public let segments: [CloudPromptSegment]?

    public init(retryText: String? = nil, displayText: String? = nil, autoAction: String? = nil,
                attachments: [CloudPromptAttachment]? = nil, segments: [CloudPromptSegment]? = nil) {
        self.retryText = retryText
        self.displayText = displayText
        self.autoAction = autoAction
        self.attachments = attachments
        self.segments = segments
    }
}

public enum CloudPromptMode: String, Codable, Sendable {
    case prompt
    case steer
}

public struct CloudPromptPlanReview: Codable, Sendable {
    public let id: String
    public let decision: CloudPromptPlanDecision

    public init(id: String, decision: CloudPromptPlanDecision) {
        self.id = id
        self.decision = decision
    }
}

public enum CloudPromptPlanDecision: String, Codable, Sendable {
    case approve
    case reject
}

public enum CloudPromptPermissionMode: String, Codable, Sendable {
    case plan
    case bypass
}

public struct CloudPromptRequest: Codable, Sendable {
    public let chatId: String
    public let userMessageId: String
    public let agentId: CloudAgentID
    public let model: String?
    public let effort: String?
    public let mode: CloudPromptMode?
    public let permissionMode: CloudPromptPermissionMode?
    public let planReview: CloudPromptPlanReview?
    public let prompt: [CloudPromptContent]
    public let startedAt: Int
    public let bubble: CloudPromptBubble?

    public init(chatId: String, userMessageId: String, agentId: CloudAgentID, model: String? = nil,
                effort: String? = nil, mode: CloudPromptMode? = nil, permissionMode: CloudPromptPermissionMode? = nil,
                planReview: CloudPromptPlanReview? = nil, prompt: [CloudPromptContent], startedAt: Int,
                bubble: CloudPromptBubble? = nil) {
        self.chatId = chatId
        self.userMessageId = userMessageId
        self.agentId = agentId
        self.model = model
        self.effort = effort
        self.mode = mode
        self.permissionMode = permissionMode
        self.planReview = planReview
        self.prompt = prompt
        self.startedAt = startedAt
        self.bubble = bubble
    }
}

public struct CloudPromptReceipt: Codable, Sendable {
    public let workspaceId: String
    public let chatId: String
    public let userMessageId: String
    public let sequence: String
    public let epoch: String
    public let acceptedAt: String
    public let workspaceState: CloudWorkspaceState
}

public struct CloudPromptReply: Codable, Sendable {
    public let receipt: CloudPromptReceipt
}

public enum CloudPromptState: String, Codable, Sendable {
    case queued
    case inboxed
    case dispatching
    case accepted
    case completed
    case failed
    case cancelled
    case interrupted
}

public struct CloudPromptStatus: Codable, Sendable {
    public let receipt: CloudPromptReceipt
    public let state: CloudPromptState
    public let payload: CloudPromptRequest?
    public let cancelRequested: Bool

    private enum CodingKeys: String, CodingKey {
        case receipt
        case state
        case payload
        case cancelRequested
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        receipt = try container.decode(CloudPromptReceipt.self, forKey: .receipt)
        state = try container.decode(CloudPromptState.self, forKey: .state)
        payload = try container.decode(CloudPromptRequest?.self, forKey: .payload)
        cancelRequested = try container.decode(Bool.self, forKey: .cancelRequested)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(receipt, forKey: .receipt)
        try container.encode(state, forKey: .state)
        try container.encode(payload, forKey: .payload)
        try container.encode(cancelRequested, forKey: .cancelRequested)
    }
}

public struct CloudPromptListQuery: Codable, Sendable {
    public let chatId: String
    public let after: String
    public let limit: Int
    public enum PayloadFlag: String, Codable, Sendable { case included = "true", omitted = "false" }
    public let includePayload: PayloadFlag

    public init(chatId: String, after: String = "0", limit: Int = 100, includePayload: PayloadFlag = .included) {
        self.chatId = chatId
        self.after = after
        self.limit = limit
        self.includePayload = includePayload
    }

    public var queryItems: [URLQueryItem] {
        [
            URLQueryItem(name: "chatId", value: chatId),
            URLQueryItem(name: "after", value: after),
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "includePayload", value: includePayload.rawValue),
        ]
    }
}

public struct CloudPromptListResponse: Codable, Sendable {
    public let epoch: String
    public let items: [CloudPromptStatus]
    public let nextAfter: String?
    public let queueRevision: Int
}

public struct CloudPromptStopRequest: Codable, Sendable {
    public let chatId: String
    public let throughEpoch: String

    public init(chatId: String, throughEpoch: String) {
        self.chatId = chatId
        self.throughEpoch = throughEpoch
    }
}

public struct CloudPromptStopReply: Codable, Sendable {
    public let chatId: String
    public let epoch: String
}
