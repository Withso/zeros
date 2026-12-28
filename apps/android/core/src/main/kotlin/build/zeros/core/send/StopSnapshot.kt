package build.zeros.core.send

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.chat.ChatAddress
import build.zeros.core.known

internal enum class StopAction {
    Send,
    Finished,
    Newer,
    Stopping,
    Stopped,
    Failed,
}

/** A queued successor must survive. Only a steer can complete ahead of its running opener. */
internal class StopSnapshot(
    val epoch: Long,
    val items: List<PromptStatus>,
) {
    private val active = items.filter { it.receipt.epoch == epoch && !it.cancelRequested }
    private val pending = active.filter { it.state.known?.isOver != true }
    val current =
        pending.lastOrNull()?.let { last ->
            active.last {
                it === last ||
                    (it.receipt.sequence > last.receipt.sequence && it.state.known == PromptState.Completed)
            }
        }

    fun target(
        id: String?,
        mine: PromptReceipt?,
        joined: Set<String>,
    ): PromptReceipt? {
        val opener =
            items.find { it.receipt.userMessageId == id }
                ?: items.find { it.receipt.userMessageId == mine?.userMessageId }
                ?: return null
        val next = current ?: return opener.receipt
        val follows = next.state.known == PromptState.Completed || next.receipt.userMessageId in joined
        val sameTurn = pending.all { it == opener || it.receipt.userMessageId in joined }
        return if (opener in pending && sameTurn && follows) next.receipt else opener.receipt
    }

    fun action(
        stop: PendingStop,
        repeat: Boolean,
    ): StopAction {
        val target = items.find { it.receipt.sequence == stop.sequence }
        if (stop.messageId != null && target != null && target.receipt.userMessageId != stop.messageId) {
            return StopAction.Newer
        }
        // The target may be a steer. Its own delivery does not end the turn.
        val opener = items.find { it.receipt.userMessageId == stop.turnId } ?: target
        val latest = current?.receipt
        val newer =
            latest != null && (
                latest.epoch > stop.epoch || (stop.sequence != null && latest.sequence > stop.sequence)
            )
        val ended = opener == null || opener.state.known?.isOver == true
        return when {
            !ended && opener.cancelRequested -> {
                StopAction.Stopping
            }

            newer -> {
                StopAction.Newer
            }

            opener?.state?.known == PromptState.Completed || opener?.state?.known == PromptState.Failed -> {
                StopAction.Finished
            }

            opener?.cancelRequested == true || stop.accepted || epoch > stop.epoch -> {
                if (ended) StopAction.Stopped else StopAction.Stopping
            }

            ended || target == null -> {
                StopAction.Finished
            }

            repeat && epoch == stop.epoch && target == current && target.state.known != null -> {
                StopAction.Send
            }

            else -> {
                StopAction.Failed
            }
        }
    }
}

internal suspend fun CloudClient.stopSnapshot(
    chat: ChatAddress,
    after: Long,
): StopSnapshot {
    val items = mutableListOf<PromptStatus>()
    var cursor = after
    while (true) {
        val page = prompts(chat, cursor)
        items += page.items
        val next = page.nextAfter ?: return StopSnapshot(page.epoch, items)
        if (next <= cursor) throw CloudFailure(CloudFailure.Reason.Unreadable)
        cursor = next
    }
}

/** A valid target that lost the race gets a result, not an HTTP error. */
internal val CloudFailure.rejectsStopFields: Boolean
    get() = reason == CloudFailure.Reason.Refused && status == 400 && code == "invalid_request"

/** A message that arrived after its Stop can only be stopped when it is alone. */
internal suspend fun CloudClient.stopLate(
    chat: ChatAddress,
    receipt: PromptReceipt,
): Boolean {
    if (targetsStop) {
        try {
            return stop(chat, receipt.epoch, receipt.sequence, receipt.userMessageId).result == "stopped"
        } catch (failure: CloudFailure) {
            if (failure.reason != CloudFailure.Reason.Refused) throw failure
            if (!failure.rejectsStopFields) return false
            val snapshot = stopSnapshot(chat, 0)
            val current = snapshot.items.singleOrNull { it.state.known?.isOver != true } ?: return false
            if (current != snapshot.current || current.state.known == null) return false
            val now = current.receipt
            if (now.sequence != receipt.sequence || now.epoch != receipt.epoch) return false
            if (now.userMessageId != receipt.userMessageId) return false
        }
    }
    return stop(chat, receipt.epoch).epoch > receipt.epoch
}
