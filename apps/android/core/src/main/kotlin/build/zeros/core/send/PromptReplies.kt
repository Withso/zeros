package build.zeros.core.send

import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** The server has the message. It gives the same one again when the same request comes twice. */
@Serializable
public data class PromptReceipt(
    val workspaceId: String,
    val chatId: String,
    val userMessageId: String,
    /** Its place among all messages of the session. */
    val sequence: Long,
    /** How often the chat had been stopped before it. */
    val epoch: Long,
    /** Before the message woke it. */
    val workspaceState: ServerValue<WorkspaceState>,
    /** When the server took it. */
    val acceptedAt: String? = null,
)

@Serializable
internal class PromptReply(
    val receipt: PromptReceipt,
)

@Serializable
public enum class PromptState {
    @SerialName("queued")
    Queued,

    /** The workspace has it. */
    @SerialName("inboxed")
    Inboxed,

    @SerialName("dispatching")
    Dispatching,

    /** The agent works on it. */
    @SerialName("accepted")
    Accepted,

    @SerialName("completed")
    Completed,

    @SerialName("failed")
    Failed,

    @SerialName("cancelled")
    Cancelled,

    /** The workspace restarted in the middle of it. */
    @SerialName("interrupted")
    Interrupted,
    ;

    public val isOver: Boolean get() = this == Completed || this == Failed || this == Cancelled || this == Interrupted
}

@Serializable
public enum class CancelCause {
    /** A person stopped the chat or the workspace. The server doesn't say who. */
    @SerialName("user")
    Person,

    @SerialName("worker_silent")
    WorkspaceSilent,

    @SerialName("idle_stop")
    WorkspaceSlept,
}

/** What became of a message that the server has. The last three come only to an app that asks for them by name. */
@Serializable
public data class PromptStatus(
    val receipt: PromptReceipt,
    val state: ServerValue<PromptState>,
    val cancelRequested: Boolean,
    /** Cancelled because the workspace didn't start. */
    val startFailed: Boolean?,
    val cancelCause: ServerValue<CancelCause>?,
    /** It failed after an agent had begun with it. */
    val begun: Boolean?,
    val stoppedByUserId: String? = null,
    val modelOverloaded: Boolean? = null,
)

/** One page of a chat's messages from everyone, the oldest first. */
@Serializable
internal class PromptList(
    val epoch: Long,
    val items: List<PromptStatus>,
    /** Where the next page starts. Null after the last one. */
    val nextAfter: Long?,
    val stopCount: String? = null,
)

@Serializable
internal class StopReply(
    val chatId: String,
    val epoch: Long,
    val result: String? = null,
)
