package build.zeros.core.above

import build.zeros.core.ServerValue
import build.zeros.core.chat.Transcript
import build.zeros.core.send.CancelCause
import build.zeros.core.send.PromptState
import build.zeros.core.send.PromptStatus
import build.zeros.core.trouble.TurnEnd
import build.zeros.core.trouble.instant

/** What the server said about the last messages, and when that was. */
internal data class TurnEnds(
    val statuses: List<PromptStatus> = emptyList(),
    /** The newest turn of the transcript at that time. */
    val turnId: String? = null,
) {
    /**
     * Those that still belong to the session. One that [transcript] doesn't have counts only when it was sent after all
     * that it has, and not when it is in [own]: then this phone's queue tells of it.
     */
    fun of(
        transcript: Transcript?,
        turnId: String?,
        own: Set<String>,
    ): List<TurnEnd> {
        val before = transcript?.historyState?.beforeEpoch?.toLongOrNull() ?: 0
        val shown = transcript?.messages.orEmpty().mapTo(HashSet()) { it.id }
        transcript?.opening?.let { shown += it.id }
        val current = statuses.filter { it.receipt.epoch >= before }.sortedBy { it.receipt.sequence }
        val last = current.indexOfLast { it.receipt.userMessageId in shown }
        return current
            .filterIndexed { index, status ->
                val id = status.receipt.userMessageId
                id in shown || (index > last && turnId == this.turnId && id !in own)
            }.map { it.end }
    }

    private companion object {
        val PromptStatus.end: TurnEnd
            get() =
                TurnEnd(
                    messageId = receipt.userMessageId,
                    state = state.map { it.end },
                    startFailed = startFailed == true,
                    cancelCause = cancelCause?.map { it.end },
                    begun = begun == true,
                    modelOverloaded = modelOverloaded == true,
                    acceptedAt = instant(receipt.acceptedAt),
                    stoppedByUserId = stoppedByUserId,
                )

        val PromptState.end: TurnEnd.State
            get() =
                when (this) {
                    PromptState.Queued -> TurnEnd.State.Queued
                    PromptState.Inboxed -> TurnEnd.State.Inboxed
                    PromptState.Dispatching -> TurnEnd.State.Dispatching
                    PromptState.Accepted -> TurnEnd.State.Accepted
                    PromptState.Completed -> TurnEnd.State.Completed
                    PromptState.Failed -> TurnEnd.State.Failed
                    PromptState.Cancelled -> TurnEnd.State.Cancelled
                    PromptState.Interrupted -> TurnEnd.State.Interrupted
                }

        val CancelCause.end: TurnEnd.CancelCause
            get() =
                when (this) {
                    CancelCause.Person -> TurnEnd.CancelCause.Person
                    CancelCause.WorkspaceSilent -> TurnEnd.CancelCause.SilentMachine
                    CancelCause.WorkspaceSlept -> TurnEnd.CancelCause.Sleep
                }

        fun <T : Any, R : Any> ServerValue<T>.map(change: (T) -> R): ServerValue<R> =
            when (this) {
                is ServerValue.Known -> ServerValue.Known(change(value))
                is ServerValue.Unknown -> this
            }
    }
}
