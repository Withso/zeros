package build.zeros.core.chat

import build.zeros.core.CloudFailure
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkProtocol
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/** Shares one reader between the screens of this chat. Only the mirror in Chat.state is saved or counted as read. */
internal class LiveRows(
    private val chatId: String,
    private val history: StateFlow<ChatState>,
    private val scope: CoroutineScope,
    private val askAgain: () -> Unit,
) {
    private val transcript = LiveTranscript(askAgain)
    private val changed = MutableStateFlow(0L)
    private val screens = mutableListOf<WorkspaceLink>()
    private var watching: WorkspaceLink? = null
    private var reader: Job? = null
    private var last: MessageWindow? = null
    private var generation = 0L
    private var ended = false

    val size: Long get() = transcript.size

    fun showing(link: WorkspaceLink): Flow<ChatState> =
        channelFlow {
            withContext(scope.coroutineContext.minusKey(Job)) {
                screens += link
                watch()
                try {
                    combine(history, changed) { _, _ ->
                        val state = history.value
                        state.copy(transcript = transcript.over(state.transcript))
                    }.collect { send(it) }
                } finally {
                    screens -= link
                    watch()
                }
            }
        }.conflate()

    fun removed(id: String) {
        generation++
        transcript.removed(id)
        changed.value++
    }

    fun clear(end: Boolean = false) {
        generation++
        transcript.clear()
        last = null
        if (end) {
            ended = true
            reader?.cancel()
        }
        changed.value++
    }

    private fun watch() {
        val link = screens.lastOrNull()
        if (ended || watching === link) return
        watching = link
        reader?.cancel()
        reader =
            link?.let {
                scope.launch {
                    link.state.collectLatest { state ->
                        if (state == LinkState.Open) listen(link)
                    }
                }
            }
    }

    private suspend fun listen(link: WorkspaceLink): Unit =
        coroutineScope {
            val wishes = Channel<Unit>(Channel.CONFLATED)
            var refused = false
            launch {
                link.frames.collect { frame ->
                    when {
                        frame.type == LinkProtocol.READY -> {
                            generation++
                            refused = false
                        }

                        !frame.changes(chatId) || refused -> {
                            return@collect
                        }

                        frame.has("conversationContext") -> {
                            generation++
                        }
                    }
                    wishes.trySend(Unit)
                }
            }
            for (wish in wishes) {
                if (refused) continue
                val began = generation
                val previous = last
                val next =
                    try {
                        link.newest(chatId, previous)
                    } catch (failure: CloudFailure) {
                        if (began == generation && failure.reason == CloudFailure.Reason.Refused) refused = true
                        null
                    }
                ensureActive()
                if (began != generation || link.state.value != LinkState.Open) continue
                if (next == null) {
                    last = null
                    askAgain()
                    continue
                }
                if (next === previous) continue
                if (previous != null && next.feed.epoch == previous.feed.epoch &&
                    next.feed.sequence < previous.feed.sequence
                ) {
                    continue
                }
                last = next
                transcript.take(next)
                changed.value++
            }
        }

    private fun LinkFrame.has(kind: String) = (fields["kinds"] as? JsonArray)?.contains(JsonPrimitive(kind)) == true

    private fun LinkFrame.changes(id: String): Boolean =
        type == "DB_CHANGED" && has("messages") &&
            (fields["chatIds"] as? JsonArray)?.contains(JsonPrimitive(id)) == true
}
