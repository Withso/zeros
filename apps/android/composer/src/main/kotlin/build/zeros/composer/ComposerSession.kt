package build.zeros.composer

import build.zeros.composer.over.CompactLook
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Pill
import build.zeros.core.composer.SlashCommand
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.WorkspaceTools
import build.zeros.core.send.PromptSpeed
import kotlinx.coroutines.flow.StateFlow

/** The rest of the session, as the message field sees it. Everything here is called on the main thread. */
public interface ComposerSession {
    public val news: StateFlow<SessionNews>
    public val workspaceTools: WorkspaceTools? get() = null

    public val speedSoFar: PromptSpeed? get() = news.value.speedSoFar

    /** What the agent asks on the screen now, so what the person says next answers it. */
    public val asked: String?

    /** Capture the destination and options at the tap, even when the files have to finish first. */
    public fun delivery(
        choice: AgentChoice?,
        asked: String?,
        unavailable: Boolean,
    ): suspend (Draft, String?) -> Boolean

    /** A closed or deleted chat can have changed without a notice while the files travelled. */
    public suspend fun checkAfterUpload(): Boolean = true

    public fun writing() {}

    public fun stopAgent()

    /** The person wants the workspace now, for its files or for an upload. */
    public fun startWorkspace()

    /** `/compact`, and the same button in "Context and limits". */
    public fun compact()

    public fun startChat(choice: AgentChoice?)

    /** An edit hides the chat's own draft. Only the message in the field moves. */
    public fun switchAgent(
        choice: AgentChoice,
        isEdit: Boolean,
        read: () -> Draft,
        queuedId: String?,
        onResult: (ChatAddress?) -> Unit,
    )

    /** Where a quote, a comment or a chat comes from. */
    public fun open(content: TileContent)

    public fun open(
        pill: Pill,
        wasWriting: Boolean,
    )
}

public data class SessionNews(
    /** Its name in the notification of a big upload. */
    val title: String = "",
    val hint: ComposerHint = ComposerHint.FollowUp,
    /** Null while no agent works. */
    val stop: StopLook? = null,
    /** The agent of a chat that has begun. */
    val agent: String? = null,
    /** What it ran with last. */
    val last: AgentChoice? = null,
    val speedSoFar: PromptSpeed? = last?.speed,
    /** What the running agent said it knows. */
    val commands: List<SlashCommand> = emptyList(),
    /** Null where nobody can ask for room, as in a workspace that is shared. */
    val compact: CompactLook? = null,
    /** No other message can wait. One that waits can still be changed. */
    val isFull: Boolean = false,
)

/** A message that waits, or one that was sent before, to be changed in the field. What stood there comes back after it. */
public class MessageToChange(
    public val id: String,
    public val message: Draft,
    /** The session has it, so the new words are sent, and nothing is only saved. */
    internal val isInSession: Boolean = false,
    internal val restorable: Boolean = false,
    internal val choice: AgentChoice? = null,
    internal val onSave: suspend (Draft, AgentChoice?, String?) -> Boolean,
    internal val onStop: () -> Unit = {},
)
