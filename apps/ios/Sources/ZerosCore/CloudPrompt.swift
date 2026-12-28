import Foundation

public enum CloudPromptAudience: String, Codable, Sendable {
    case user
    case assistant
}

public struct CloudPromptAnnotationsValue<Format: CloudPromptFormat>: Codable, Sendable {
    public let audience: [Format.Audience]?
    public let lastModified: String?
    public let priority: Double?

    public init(audience: [Format.Audience]? = nil, lastModified: String? = nil, priority: Double? = nil) {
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

public enum CloudStoredPromptResource: Codable, Sendable {
    case known(CloudPromptResource)
    case unknown([String: CloudJSONValue])

    private enum Keys: String, CodingKey { case text, blob }

    public init(from decoder: Decoder) throws {
        let keys = try decoder.container(keyedBy: Keys.self)
        if keys.contains(.text) || keys.contains(.blob) {
            self = try .known(CloudPromptResource(from: decoder))
        } else {
            self = try .unknown([String: CloudJSONValue](from: decoder))
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .known(let resource): try resource.encode(to: encoder)
        case .unknown(let fields): try fields.encode(to: encoder)
        }
    }
}

public enum CloudPromptContentValue<Format: CloudPromptFormat>: CloudPromptVariant {
    case text(text: String, annotations: CloudPromptAnnotationsValue<Format>?)
    case image(data: String, mimeType: String, uri: String?, annotations: CloudPromptAnnotationsValue<Format>?)
    case audio(data: String, mimeType: String, annotations: CloudPromptAnnotationsValue<Format>?)
    case resourceLink(uri: String, name: String, description: String?, mimeType: String?, size: Double?, title: String?, annotations: CloudPromptAnnotationsValue<Format>?)
    case resource(resource: Format.Resource, annotations: CloudPromptAnnotationsValue<Format>?)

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

    public static func recognizes(type: String) -> Bool { Kind(rawValue: type) != nil }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let annotations = try container.decodeIfPresent(CloudPromptAnnotationsValue<Format>.self, forKey: .annotations)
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
            self = .resource(resource: try container.decode(Format.Resource.self, forKey: .resource), annotations: annotations)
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

public struct CloudPromptAttachmentValue<Format: CloudPromptFormat>: Codable, Sendable {
    public let name: String
    public let mimeType: String
    public let kind: Format.AttachmentKind
    public let delivery: Format.Delivery?
    public let size: Double?
    public let thumbnailUri: String?
    public let diskPath: String?
    public let attachmentId: String?

    public init(name: String, mimeType: String, kind: Format.AttachmentKind, delivery: Format.Delivery? = nil, size: Double? = nil,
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

public enum CloudPromptSegmentValue<Format: CloudPromptFormat>: CloudPromptVariant {
    case text(String)
    case mention(label: String, path: String, kind: Format.MentionKind)
    case attachment(CloudPromptAttachmentValue<Format>, group: CloudPromptSegmentGroup?)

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

    public static func recognizes(type: String) -> Bool { Kind(rawValue: type) != nil }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(Kind.self, forKey: .type) {
        case .text:
            self = .text(try container.decode(String.self, forKey: .text))
        case .mention:
            self = .mention(label: try container.decode(String.self, forKey: .label),
                            path: try container.decode(String.self, forKey: .path),
                            kind: try container.decode(Format.MentionKind.self, forKey: .kind))
        case .attachment:
            self = .attachment(try CloudPromptAttachmentValue<Format>(from: decoder),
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

public struct CloudPromptBubbleValue<Format: CloudPromptFormat>: Codable, Sendable {
    public let retryText: String?
    public let displayText: String?
    public let autoAction: String?
    public let attachments: [CloudPromptAttachmentValue<Format>]?
    public let segments: [Format.Segment]?

    public init(retryText: String? = nil, displayText: String? = nil, autoAction: String? = nil,
                attachments: [CloudPromptAttachmentValue<Format>]? = nil, segments: [Format.Segment]? = nil) {
        self.retryText = retryText
        self.displayText = displayText
        self.autoAction = autoAction
        self.attachments = attachments
        self.segments = segments
    }
}

public enum CloudPromptSpeed: String, Codable, Sendable { case off, fast }

public enum CloudPromptMode: String, Codable, Sendable {
    case prompt
    case steer
}

public struct CloudPromptPlanReviewValue<Format: CloudPromptFormat>: Codable, Sendable {
    public let id: String
    public let decision: Format.Decision

    public init(id: String, decision: Format.Decision) {
        self.id = id
        self.decision = decision
    }
}

extension CloudPromptPlanReviewValue: Equatable where Format.Decision: Equatable {}

public enum CloudPromptPlanDecision: String, Codable, Sendable {
    case approve
    case reject
}

public enum CloudPromptPermissionMode: String, Codable, Sendable {
    case plan
    case bypass
}

public struct CloudPromptBodyValue<Format: CloudPromptFormat>: Codable, Sendable {
    public let chatId: String
    public let userMessageId: String
    public let agentId: Format.Agent
    public let model: String?
    public let effort: String?
    public let speed: Format.Speed?
    public let mode: Format.Mode?
    public let permissionMode: Format.PermissionMode?
    public let planReview: CloudPromptPlanReviewValue<Format>?
    public let prompt: [Format.Content]
    /// Unix epoch milliseconds, not seconds or Foundation reference-date seconds.
    public let startedAt: Int
    public let bubble: CloudPromptBubbleValue<Format>?

    public init(chatId: String, userMessageId: String, agentId: Format.Agent, model: String? = nil,
                effort: String? = nil, speed: Format.Speed? = nil, mode: Format.Mode? = nil, permissionMode: Format.PermissionMode? = nil,
                planReview: CloudPromptPlanReviewValue<Format>? = nil, prompt: [Format.Content], startedAt: Int,
                bubble: CloudPromptBubbleValue<Format>? = nil) {
        self.chatId = chatId
        self.userMessageId = userMessageId
        self.agentId = agentId
        self.model = model
        self.effort = effort
        self.speed = speed
        self.mode = mode
        self.permissionMode = permissionMode
        self.planReview = planReview
        self.prompt = prompt
        self.startedAt = startedAt
        self.bubble = bubble
    }
}

extension CloudPromptBodyValue {
    /// The same request under another id, for a message that the server took and never ran.
    public func renamed(_ id: String, startedAt: Int) -> Self {
        Self(chatId: chatId, userMessageId: id, agentId: agentId, model: model, effort: effort, speed: speed, mode: mode,
             permissionMode: permissionMode, planReview: planReview, prompt: prompt, startedAt: startedAt, bubble: bubble)
    }
}

extension CloudPromptBodyValue where Format.Mode == CloudPromptMode {
    /// The same request, as a steer of the chat's running turn.
    public var steering: Self {
        Self(chatId: chatId, userMessageId: userMessageId, agentId: agentId, model: model, effort: effort, speed: speed, mode: .steer,
             permissionMode: permissionMode, planReview: planReview, prompt: prompt, startedAt: startedAt, bubble: bubble)
    }
}

public struct CloudPromptReceipt: Codable, Sendable, Equatable {
    public let workspaceId: String
    public let chatId: String
    public let userMessageId: String
    public let sequence: String
    public let epoch: String
    public let acceptedAt: String
    public let workspaceState: CloudResponseValue<CloudWorkspaceState>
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

/// What asked to cancel a message.
public enum CloudPromptCancelCause: String, Codable, Sendable {
    case person = "user"
    case workspaceSilent = "worker_silent"
    case workspaceAsleep = "idle_stop"
}

public struct CloudPromptStatus: Codable, Sendable {
    public let receipt: CloudPromptReceipt
    public let state: CloudResponseValue<CloudPromptState>
    public let payload: CloudStoredPrompt?
    public let cancelRequested: Bool
    /// The workspace didn't start, so the message never ran.
    public let startFailed: Bool
    /// What ended a cancelled message; nil when the server doesn't say, which reads as a Stop.
    public let cancelCause: CloudPromptCancelCause?
    public let stoppedByUserId: String?
    /// For a failed message, whether an agent ran it. One that never ran may go again.
    public let begun: Bool

    /// Asks the server for optional fields: it leaves them out for an app that doesn't know them.
    static let features = "prompt-start-failed-v1, prompt-cancel-cause-v1, prompt-begun-v1, prompt-wake-v1, prompt-stopper-v1, prompt-speed-v1"

    private enum CodingKeys: String, CodingKey {
        case receipt
        case state
        case payload
        case cancelRequested
        case startFailed
        case stoppedByUserId
        case cancelCause
        case begun
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        receipt = try container.decode(CloudPromptReceipt.self, forKey: .receipt)
        state = try container.decode(CloudResponseValue<CloudPromptState>.self, forKey: .state)
        payload = try container.decode(CloudStoredPrompt?.self, forKey: .payload)
        cancelRequested = try container.decode(Bool.self, forKey: .cancelRequested)
        startFailed = try container.decodeIfPresent(Bool.self, forKey: .startFailed) ?? false
        stoppedByUserId = try container.decodeIfPresent(String.self, forKey: .stoppedByUserId)
        cancelCause = try container.decodeIfPresent(String.self, forKey: .cancelCause).flatMap(CloudPromptCancelCause.init(rawValue:))
        begun = try container.decodeIfPresent(Bool.self, forKey: .begun) ?? false
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(receipt, forKey: .receipt)
        try container.encode(state, forKey: .state)
        try container.encode(payload, forKey: .payload)
        try container.encode(cancelRequested, forKey: .cancelRequested)
        if startFailed { try container.encode(true, forKey: .startFailed) }
        try container.encodeIfPresent(stoppedByUserId, forKey: .stoppedByUserId)
        try container.encodeIfPresent(cancelCause, forKey: .cancelCause)
        if begun { try container.encode(true, forKey: .begun) }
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
        self.limit = min(100, max(1, limit))
        self.includePayload = includePayload
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(chatId: values.decode(String.self, forKey: .chatId),
                      after: values.decodeIfPresent(String.self, forKey: .after) ?? "0",
                      limit: values.decodeIfPresent(Int.self, forKey: .limit) ?? 100,
                      includePayload: values.decodeIfPresent(PayloadFlag.self, forKey: .includePayload) ?? .included)
    }

    public var queryItems: [URLQueryItem] {
        [
            URLQueryItem(name: "chatId", value: chatId),
            URLQueryItem(name: "after", value: after),
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "includePayload", value: includePayload.rawValue),
        ]
    }

    public func request(to endpoint: URL) throws -> URLRequest {
        var request = try CloudWorkspaceAPI.get(endpoint, queryItems: queryItems)
        request.setValue(CloudPromptStatus.features, forHTTPHeaderField: "X-Zeros-Client-Features")
        CloudWorkspaceAPI.setCapabilities(on: &request)
        return request
    }
}

public struct CloudPromptListResponse: Codable, Sendable {
    public let epoch: String
    public let stopCount: String?
    public let items: [CloudPromptStatus]
    public let nextAfter: String?
    public let queueRevision: Int
}

public enum CloudPromptPagingError: Error { case queueChanged, noContinuation }

/// Without the cache header the rows are everyone's in this chat, not the viewer's private queue.
public struct CloudChatPromptPages: Sendable {
    public private(set) var everyoneInChat: [CloudPromptStatus]
    public private(set) var nextAfter: String?
    public let queueRevision: Int
    public let epoch: String

    public init(_ first: CloudPromptListResponse) {
        everyoneInChat = first.items
        nextAfter = first.nextAfter
        queueRevision = first.queueRevision
        epoch = first.epoch
    }

    public mutating func append(_ page: CloudPromptListResponse) throws {
        guard nextAfter != nil else { throw CloudPromptPagingError.noContinuation }
        guard page.queueRevision == queueRevision else { throw CloudPromptPagingError.queueChanged }
        everyoneInChat.append(contentsOf: page.items)
        nextAfter = page.nextAfter
    }
}

public enum CloudPromptStopOutcome: Sendable {
    /// The old epoch has ended. A stale Stop has this same reply without cancelling anything.
    case epochAdvanced
    case newerTurn, alreadyFinished
    case readEpochAndOfferStop
}

public struct CloudPromptStopRequest: Codable, Sendable, Equatable {
    public let chatId: String
    public let throughEpoch: String

    public let expectedSequence: String?
    public let expectedUserMessageId: String?

    public init(chatId: String, throughEpoch: String) {
        self.chatId = chatId
        self.throughEpoch = throughEpoch
        expectedSequence = nil
        expectedUserMessageId = nil
    }

    public init(chatId: String, throughEpoch: String, expectedSequence: String, expectedUserMessageId: String) {
        self.chatId = chatId
        self.throughEpoch = throughEpoch
        self.expectedSequence = expectedSequence
        self.expectedUserMessageId = expectedUserMessageId
    }

    public func outcome(for reply: CloudPromptStopReply) -> CloudPromptStopOutcome {
        guard reply.chatId == chatId, let sent = Int64(throughEpoch), let observed = Int64(reply.epoch),
              sent >= 0, observed >= 0 else { return .readEpochAndOfferStop }
        switch reply.result {
        case "newer_turn": return .newerTurn
        case "already_finished": return .alreadyFinished
        case "stopped", nil: return observed > sent ? .epochAdvanced : .readEpochAndOfferStop
        default: return .readEpochAndOfferStop
        }
    }
}

public struct CloudPromptStopReply: Codable, Sendable {
    public let result: String?
    public let chatId: String
    public let epoch: String
}
