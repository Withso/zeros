package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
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
                        val transcript = next()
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

    private suspend fun save(transcript: Transcript) {
        if (transcript == copy) return
        if (kept.save(address, transcript, copy) && !hasEnded) copy = transcript
    }

    private suspend fun forget() {
        kept.erase(address)
        copy = null
        mutableState.value = ChatState()
    }

    private suspend fun changed(from: Transcript): Transcript {
        val changes = client.changes(address, from.revision)
        return from.with(changes) ?: newest(changes.messageCount)
    }

    private suspend fun older(from: Transcript): Transcript {
        val page = client.messages(address, from.older ?: return changed(from))
        val longer = from.with(page)
        return when {
            longer == null -> newest(page.messageCount)
            page.revision == from.revision -> longer
            else -> changed(longer)
        }
    }

    /** Starts over with the last page of a session that has about [count] messages. */
    private suspend fun newest(count: Int? = null): Transcript {
        var last = count ?: client.changes(address, revision = 0).messageCount
        repeat(TRIES) {
            // There is room for what comes in the meantime.
            val from = maxOf(0, last - HistoryRequest.PAGE + ROOM)
            val page = client.messages(address, from until from + HistoryRequest.PAGE)
            Transcript.of(page)?.let { return it }
            last = page.messageCount
        }
        throw CloudFailure(CloudFailure.Reason.Unreachable)
    }

    private companion object {
        const val NOT_FOUND = 404
        const val ROOM = 100
        const val TRIES = 3
        val FIRST_WAIT: Duration = 2.seconds
        val LONGEST_WAIT: Duration = 60.seconds
    }
}
