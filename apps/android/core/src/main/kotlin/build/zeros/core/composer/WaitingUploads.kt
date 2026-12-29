package build.zeros.core.composer

import build.zeros.core.chat.ChatAddress
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.map

/** The draft and an edit in the same chat can each have a pending Send. */
public data class WaitingMessage(
    val chat: ChatAddress,
    val changed: String?,
)

/** Closing a chat and completing an upload run on different threads. Only one can take the pending Send. */
public class WaitingUploads internal constructor() {
    private val jobs = MutableStateFlow(emptyMap<WaitingMessage, Job>())

    public val changes: Flow<Set<WaitingMessage>> = jobs.map { it.keys }
    public val current: Set<WaitingMessage> get() = jobs.value.keys

    public fun start(
        message: WaitingMessage,
        job: Job,
    ) {
        jobs.getAndUpdate { it + (message to job) }[message]?.cancel()
        job.invokeOnCompletion { take(message, job) }
        job.start()
    }

    public fun take(
        message: WaitingMessage,
        job: Job,
    ): Boolean {
        val before = jobs.getAndUpdate { if (it[message] === job) it - message else it }
        return before[message] === job
    }

    public fun cancel(message: WaitingMessage) {
        jobs.getAndUpdate { it - message }[message]?.cancel()
    }

    internal fun cancel(chat: ChatAddress): Boolean {
        val before = jobs.getAndUpdate { all -> all.filterKeys { it.chat != chat } }
        before.forEach { (message, job) -> if (message.chat == chat) job.cancel() }
        return WaitingMessage(chat, null) in before
    }
}
