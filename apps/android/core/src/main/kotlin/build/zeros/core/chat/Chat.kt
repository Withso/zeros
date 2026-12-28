package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.time.Clock
import java.time.Instant
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

public data class ChatState(
    /** Null while nothing is known, which is never the same as an empty session. */
    val transcript: Transcript? = null,
    /** When the server last said how the session is. Null for what an earlier start of the app saved. */
    val readAt: Instant? = null,
    val isLoading: Boolean = false,
    val isLoadingOlder: Boolean = false,
    /** Why the last read brought nothing. */
    val failure: CloudFailure? = null,
)

/** One session as this phone knows it. Everything here runs on the one thread of [scope]. */
public class Chat internal constructor(
    public val address: ChatAddress,
    private val client: CloudClient,
    private val kept: KeptChats,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private val mutableState = MutableStateFlow(ChatState())
    public val state: StateFlow<ChatState> = mutableState.asStateFlow()

    private val live = LiveRows(address.chatId, state, scope, ::askAgain)

    /** The chat as it appears on screen, including words that the history server hasn't received yet. */
    public fun showing(
        link: WorkspaceLink?,
        keepVisible: Boolean = false,
    ): Flow<ChatState> = if (link == null && !keepVisible) state else live.showing(link)

    /** The same snapshot that supplies the rows on screen, including the live tail if available. */
    public val displayed: Transcript? get() = live.shown.value ?: state.value.transcript

    /** Read the transcript already on screen without starting another live connection. */
    internal val visible: Flow<ChatState> =
        combine(live.shown, state) { visible, saved ->
            if (visible == null) saved else saved.copy(transcript = visible)
        }

    internal fun removed(id: String) {
        live.removed(id)
        askAgain()
    }

    /** Reads and saves go one after the other, so each starts from the one before. */
    private val lane = Mutex()
    private var isRestored = false

    /** What the phone has of it. */
    private var copy: Transcript? = null

    /** The newest revision that the server told of. */
    private val announced = MutableStateFlow(0L)
    private val asked = MutableStateFlow(0)
    private var screens = 0
    private var hasEnded = false

    internal val isOnScreen: Boolean get() = screens > 0

    /** What it takes of the phone's memory, in characters. */
    internal val size: Long get() = (state.value.transcript?.size ?: 0) + live.size

    /** Reads what is new. */
    public suspend fun refresh(): Unit = read { restored()?.let { changed(it) } ?: newest() }

    /** Reads the page before the oldest message here. */
    public suspend fun loadOlder() {
        if (state.value.transcript?.isComplete == true) return
        mutableState.update { it.copy(isLoadingOlder = true) }
        try {
            read { restored()?.let { older(it) } ?: newest() }
        } finally {
            mutableState.update { it.copy(isLoadingOlder = false) }
        }
    }

    /** Keeps the session up to date until it is cancelled. The app calls it while the session is on screen. */
    public suspend fun stayCurrent() {
        withContext(scope.coroutineContext.minusKey(Job)) {
            screens++
            try {
                follow()
            } finally {
                screens--
            }
        }
    }

    private suspend fun follow(): Nothing {
        var wait = FIRST_WAIT
        while (true) {
            val revision = announced.value
            val ask = asked.value
            refresh()
            if (state.value.failure?.reason == CloudFailure.Reason.Unreachable) {
                // The server says each change once.
                withTimeoutOrNull(wait) { asked.first { it != ask } }
                wait = minOf(wait * 2, LONGEST_WAIT)
            } else {
                wait = FIRST_WAIT
                combine(announced, asked, ::Pair).first { (nextRevision, nextAsk) ->
                    nextAsk != ask || nextRevision > maxOf(revision, revisionHere)
                }
            }
        }
    }

    /** The server said how far the session is. Only one on screen reads that at once. */
    internal fun announce(revision: Long): Unit = announced.update { maxOf(it, revision) }

    /** Something may have been missed. */
    internal fun askAgain(): Unit = asked.update { it + 1 }

    /** The access to its workspace ended. An answer that is still on its way changes nothing any more. */
    internal fun end() {
        hasEnded = true
        live.clear(end = true)
        copy = null
        mutableState.value = ChatState(failure = CloudFailure(CloudFailure.Reason.Refused, NOT_FOUND))
    }

    private val revisionHere: Long get() = state.value.transcript?.revision ?: -1

    private suspend fun read(next: suspend () -> Transcript): Unit =
        scope
            .async {
                lane.withLock {
                    if (hasEnded) return@withLock
                    mutableState.update { it.copy(isLoading = true) }
                    try {
                        val transcript = withOpening(next())
                        if (hasEnded) return@withLock
                        mutableState.update {
                            it.copy(
                                transcript = transcript,
                                readAt = clock.instant(),
                                failure = null,
                            )
                        }
                        save(transcript)
                    } catch (failure: CloudFailure) {
                        if (hasEnded) return@withLock
                        // It was deleted, or this account can't see it any more.
                        if (failure.status == NOT_FOUND) forget()
                        mutableState.update { it.copy(failure = failure) }
                    } finally {
                        mutableState.update { it.copy(isLoading = false) }
                    }
                }
            }.await()

    /** History may start at a steer and omit the person who began that turn. */
    private suspend fun withOpening(page: Transcript): Transcript {
        var current = page
        while (!current.isComplete && current.messages.none { it.beginsTurn }) {
            val opening = current.opening
            val before = opening?.let { Message(0, it.id, it.kind, it.payload, it.createdAt) }
            if (before?.beginsTurn == true) break
            if (current.messages.none { it.isByPerson } && before?.isByPerson != true) break
            val more =
                try {
                    older(current)
                } catch (failure: CloudFailure) {
                    // Keep the page already on the phone. The outer read reports the failure and retries.
                    if (!hasEnded && failure.reason == CloudFailure.Reason.Unreachable) {
                        mutableState.update { it.copy(transcript = current, readAt = clock.instant()) }
                        save(current)
                    }
                    throw failure
                }
            if (more.first >= current.first) break
            current = more
        }
        return current
    }

    private suspend fun restored(): Transcript? {
        if (!isRestored) {
            val restored = kept.transcript(address)
            isRestored = true
            if (hasEnded) return null
            copy = restored
            mutableState.update { it.copy(transcript = copy) }
        }
        return state.value.transcript
    }

    private suspend fun save(whole: Transcript) {
        val transcript = whole.toKeep()
        if (transcript == copy) return
        if (kept.save(address, transcript, copy) && !hasEnded) copy = transcript
    }

    /** A copy is read all at once, so a very long session keeps only its newest part. */
    private fun Transcript.toKeep(): Transcript {
        if (size <= MOST_KEPT) return this
        val asBefore = copy?.let { from(it.first) }
        return asBefore?.takeIf { it.size <= MOST_KEPT } ?: from(placeOf(MOST_KEPT / 2))
    }

    private suspend fun forget() {
        live.clear()
        copy = null
        mutableState.value = ChatState()
        kept.erase(address)
    }

    private suspend fun changed(from: Transcript): Transcript = withNews(from) ?: anew(from)

    /** Null if it has to be read again. */
    private suspend fun withNews(from: Transcript): Transcript? =
        try {
            from.with(client.changes(address, from.revision))
        } catch (failure: CloudFailure) {
            if (failure.code == CloudFailure.TOO_LONG) null else throw failure
        }

    /** Starts over, but goes as far back as [from], where the person may be reading. */
    private suspend fun anew(from: Transcript): Transcript {
        var transcript = newest(from.messageCount)
        // Not until it is there, because the session can change again and again.
        repeat(from.messages.size / HistoryRequest.PAGE + 1) {
            if (transcript.first <= from.first) return transcript
            val page = page(transcript.older ?: return transcript)
            val longer = transcript.with(page)
            transcript =
                when {
                    longer == null -> newest(page.messageCount)
                    page.revision == transcript.revision -> longer
                    else -> withNews(longer) ?: newest(page.messageCount)
                }
        }
        return transcript
    }

    private suspend fun older(from: Transcript): Transcript {
        val page = page(from.older ?: return changed(from))
        val longer = from.with(page)
        return when {
            longer == null -> newest(page.messageCount)
            page.revision == from.revision -> longer
            else -> changed(longer)
        }
    }

    /** Starts over with the last page of a session that has about [count] messages. */
    private suspend fun newest(count: Int? = null): Transcript {
        var last = count ?: client.messages(address, 0 until 1).messageCount
        repeat(TRIES) {
            // There is room for what comes in the meantime.
            val from = maxOf(0, last - HistoryRequest.PAGE + ROOM)
            val page = page(from until from + HistoryRequest.PAGE)
            Transcript.of(page)?.let { return it }
            last = page.messageCount
        }
        throw CloudFailure(CloudFailure.Reason.Unreachable)
    }

    /** The messages at [indices], or only the last of them where all are too much for a phone. */
    private suspend fun page(indices: IntRange): MessagePage =
        try {
            client.messages(address, indices)
        } catch (failure: CloudFailure) {
            val count = indices.count()
            if (failure.code != CloudFailure.TOO_LONG || count == 1) throw failure
            page(indices.last - count / 2 + 1..indices.last)
        }

    private companion object {
        /** In characters. */
        const val MOST_KEPT = 16L * 1024 * 1024
        const val NOT_FOUND = 404
        const val ROOM = 100
        const val TRIES = 3
        val FIRST_WAIT: Duration = 2.seconds
        val LONGEST_WAIT: Duration = 60.seconds
    }
}
