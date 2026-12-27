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
    private var retry: Channel<Unit>? = null
    private var disputed: Long? = null
    private var checkWindow = false
    private val transcript =
        LiveTranscript(askAgain) {
            if (!checkWindow) {
                val wishes = retry
                if (wishes != null) {
                    checkWindow = true
                    wishes.trySend(Unit)
                } else if (disputed != history.value.transcript?.revision) {
                    disputed = history.value.transcript?.revision
                    askAgain()
                }
            }
        }
    private val changed = MutableStateFlow(0L)
    private val screens = mutableListOf<WorkspaceLink>()
    private var watching: WorkspaceLink? = null
    private var reader: Job? = null
    private var last: MessageWindow? = null
    private var generation = 0L
    private var ended = false

    val size: Long get() = transcript.size

    val shown = MutableStateFlow<Transcript?>(null)

    fun showing(link: WorkspaceLink?): Flow<ChatState> =
        channelFlow {
            withContext(scope.coroutineContext.minusKey(Job)) {
                if (link != null) screens += link
                watch()
                try {
                    combine(history, changed) { _, _ ->
                        val state = history.value
                        state.copy(
                            transcript =
                                transcript.over(
                                    state.transcript,
                                    watching?.state?.value == LinkState.Open,
                                ),
                        )
                    }.collect {
                        if (link != null) shown.value = it.transcript
                        send(it)
                    }
                } finally {
                    if (link != null) screens -= link
                    if (screens.isEmpty()) shown.value = null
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
        checkWindow = false
        disputed = null
        shown.value = null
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
        retry = null
        reader?.cancel()
        reader =
            link?.let {
                scope.launch {
                    link.state.collectLatest { state ->
                        if (state == LinkState.Open) {
                            try {
                                listen(link)
                            } finally {
                                if (watching === link) retry = null
                            }
                        }
                    }
                }
            }
    }

    private suspend fun listen(link: WorkspaceLink): Unit =
        coroutineScope {
            val wishes = Channel<Unit>(Channel.CONFLATED)
            retry = wishes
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
                val checking = checkWindow
                val revision = history.value.transcript?.revision
                val next =
                    try {
                        link.newest(chatId, previous.takeUnless { checking })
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
                val reset = previous != null && previous.feed.epoch != next.feed.epoch
                val checked = (checking || reset) && revision == history.value.transcript?.revision
                if (checking) checkWindow = false
                transcript.take(next, checked)
                changed.value++
            }
        }

    private fun LinkFrame.has(kind: String) = (fields["kinds"] as? JsonArray)?.contains(JsonPrimitive(kind)) == true

    private fun LinkFrame.changes(id: String): Boolean =
        type == "DB_CHANGED" && has("messages") &&
            (fields["chatIds"] as? JsonArray)?.contains(JsonPrimitive(id)) == true
}
