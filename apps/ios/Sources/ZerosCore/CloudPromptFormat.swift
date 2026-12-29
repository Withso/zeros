/// The wire fields are shared, but a server-stored future value must not
/// become legal input to a new prompt send.
public protocol CloudPromptFormat: Sendable {
    associatedtype Agent: Codable & Sendable
    associatedtype Audience: Codable & Sendable
    associatedtype Speed: Codable & Sendable
    associatedtype Mode: Codable & Sendable
    associatedtype PermissionMode: Codable & Sendable
    associatedtype AttachmentKind: Codable & Sendable
    associatedtype Delivery: Codable & Sendable
    associatedtype MentionKind: Codable & Sendable
    associatedtype Decision: Codable & Sendable
    associatedtype Content: Codable & Sendable
    associatedtype Resource: Codable & Sendable
    associatedtype Segment: Codable & Sendable
}

public enum CloudOutgoingPromptFormat: CloudPromptFormat {
    public typealias Agent = CloudAgentID
    public typealias Audience = CloudPromptAudience
    public typealias Speed = CloudPromptSpeed
    public typealias Mode = CloudPromptMode
    public typealias PermissionMode = CloudPromptPermissionMode
    public typealias AttachmentKind = CloudPromptAttachmentKind
    public typealias Delivery = CloudPromptAttachmentDelivery
    public typealias MentionKind = CloudPromptMentionKind
    public typealias Decision = CloudPromptPlanDecision
    public typealias Content = CloudPromptContentValue<Self>
    public typealias Resource = CloudPromptResource
    public typealias Segment = CloudPromptSegmentValue<Self>
}

public enum CloudStoredPromptFormat: CloudPromptFormat {
    public typealias Agent = CloudResponseValue<CloudAgentID>
    public typealias Audience = CloudResponseValue<CloudPromptAudience>
    public typealias Speed = CloudResponseValue<CloudPromptSpeed>
    public typealias Mode = CloudResponseValue<CloudPromptMode>
    public typealias PermissionMode = CloudResponseValue<CloudPromptPermissionMode>
    public typealias AttachmentKind = CloudResponseValue<CloudPromptAttachmentKind>
    public typealias Delivery = CloudResponseValue<CloudPromptAttachmentDelivery>
    public typealias MentionKind = CloudResponseValue<CloudPromptMentionKind>
    public typealias Decision = CloudResponseValue<CloudPromptPlanDecision>
    public typealias Content = CloudResponseVariant<CloudPromptContentValue<Self>>
    public typealias Resource = CloudStoredPromptResource
    public typealias Segment = CloudResponseVariant<CloudPromptSegmentValue<Self>>
}

public typealias CloudPromptAnnotations = CloudPromptAnnotationsValue<CloudOutgoingPromptFormat>
public typealias CloudPromptContent = CloudPromptContentValue<CloudOutgoingPromptFormat>
public typealias CloudPromptAttachment = CloudPromptAttachmentValue<CloudOutgoingPromptFormat>
public typealias CloudPromptSegment = CloudPromptSegmentValue<CloudOutgoingPromptFormat>
public typealias CloudPromptBubble = CloudPromptBubbleValue<CloudOutgoingPromptFormat>
public typealias CloudPromptPlanReview = CloudPromptPlanReviewValue<CloudOutgoingPromptFormat>
public typealias CloudPromptRequest = CloudPromptBodyValue<CloudOutgoingPromptFormat>
public typealias CloudStoredPrompt = CloudPromptBodyValue<CloudStoredPromptFormat>
