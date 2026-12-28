package build.zeros.core.send

import build.zeros.core.AgentId
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** One part of what the agent reads. */
@Serializable
public sealed interface PromptPart {
    @Serializable
    @SerialName("text")
    public data class Text(
        val text: String,
    ) : PromptPart

    @Serializable
    @SerialName("image")
    public data class Image(
        /** In base64. */
        val data: String,
        val mimeType: String,
        val uri: String? = null,
    ) : PromptPart

    /** A file that is in the workspace already. */
    @Serializable
    @SerialName("resource_link")
    public data class Link(
        val uri: String,
        val name: String,
        val description: String? = null,
        val mimeType: String? = null,
        val size: Long? = null,
        val title: String? = null,
    ) : PromptPart

    /** The text of a file, or of anything else that has an address. */
    @Serializable
    @SerialName("resource")
    public data class Resource(
        val resource: TextResource,
    ) : PromptPart
}

@Serializable
public data class TextResource(
    val uri: String,
    /** Or [blob] instead. */
    val text: String?,
    val mimeType: String? = null,
    /** In base64. The workspace saves it as a file and tells the agent where that is. */
    val blob: String? = null,
)

/** How the message looks in the chat, where that differs from what the agent reads. */
@Serializable
public data class PromptBubble(
    /** The words that sending it again starts from. */
    val retryText: String? = null,
    val displayText: String? = null,
    val attachments: List<PromptAttachment>? = null,
    val segments: List<PromptSegment>? = null,
    /** The button that wrote the message, such as `create-pr`. The chat shows a short name in place of the words then. */
    val autoAction: String? = null,
)

@Serializable
public data class PromptAttachment(
    val name: String,
    val mimeType: String,
    val kind: AttachmentKind,
    /** `reference` for a file that the agent opens by itself. */
    val delivery: String? = null,
    val size: Long? = null,
    val thumbnailUri: String? = null,
    val diskPath: String? = null,
    val attachmentId: String? = null,
)

@Serializable
public enum class AttachmentKind {
    @SerialName("image")
    Image,

    @SerialName("text")
    Text,

    @SerialName("file")
    File,
}

@Serializable
public enum class MentionKind {
    @SerialName("file")
    File,

    @SerialName("folder")
    Folder,

    @SerialName("selection")
    Selection,
}

@Serializable
public sealed interface PromptSegment {
    @Serializable
    @SerialName("text")
    public data class Text(
        val text: String,
    ) : PromptSegment

    @Serializable
    @SerialName("mention")
    public data class Mention(
        val label: String,
        val path: String,
        val kind: MentionKind,
    ) : PromptSegment

    @Serializable
    @SerialName("attachment")
    public data class Attachment(
        val name: String,
        val mimeType: String,
        val kind: AttachmentKind,
        val delivery: String? = null,
        val size: Long? = null,
        val thumbnailUri: String? = null,
        val diskPath: String? = null,
        val attachmentId: String? = null,
    ) : PromptSegment
}

/** What the agent may do. The server takes [FullAccess] when a message names none. */
@Serializable
public enum class PermissionMode {
    @SerialName("plan")
    Plan,

    @SerialName("bypass")
    FullAccess,
}

@Serializable
public enum class PromptSpeed {
    @SerialName("off")
    Off,

    @SerialName("fast")
    Fast,

    /** The chat uses a speed that this phone can turn off but cannot request. */
    Inherited,
    ;

    public val isOn: Boolean get() = this != Off

    public companion object {
        internal fun recorded(value: String?): PromptSpeed? =
            when (value) {
                null, "" -> null
                "fast" -> Fast
                "off" -> Off
                else -> Inherited
            }
    }
}

/** What a message runs with. Null leaves it to the server. */
@Serializable
public data class SendOptions(
    val agent: AgentId,
    val model: String? = null,
    val effort: String? = null,
    val permissionMode: PermissionMode? = null,
    val speed: PromptSpeed? = null,
)

@Serializable
public enum class PlanDecision {
    @SerialName("approve")
    Approve,

    @SerialName("reject")
    Reject,
}

/** The answer to a plan that the workspace set aside. */
@Serializable
public data class PlanReview(
    val id: String,
    val decision: PlanDecision,
)

@Serializable
internal enum class PromptMode {
    @SerialName("prompt")
    Prompt,

    /** It joins the turn that is running, or runs next if it can't. */
    @SerialName("steer")
    Steer,
}

/**
 * The request that sends a message. The server refuses a field it doesn't know, and compares every byte when the same
 * [userMessageId] comes again.
 */
@Serializable
internal data class PromptBody(
    val chatId: String,
    val userMessageId: String,
    val agentId: AgentId,
    val model: String?,
    val effort: String?,
    val mode: PromptMode?,
    val permissionMode: PermissionMode?,
    val planReview: PlanReview?,
    val prompt: List<PromptPart>,
    /** In milliseconds. */
    val startedAt: Long,
    val bubble: PromptBubble?,
    val expectedStopCount: String? = null,
    val speed: PromptSpeed? = null,
)

@Serializable
internal data class StopBody(
    val chatId: String,
    val throughEpoch: String,
    val expectedSequence: String? = null,
    val expectedUserMessageId: String? = null,
)
