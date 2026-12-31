package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.ChatSize
import build.zeros.core.chat.Transcript
import build.zeros.core.known
import build.zeros.core.transcripts.isHandoffPreview
import build.zeros.core.trouble.TurnRecord
import build.zeros.core.trouble.TurnStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.time.Instant
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/**
 * The last line of the sessions. The list of the server has none, so each takes one read of its last messages. A line
 * is read again only when its session went on, and all of them share a few requests at a time.
 */
internal class RoomLines(
    private val client: CloudClient,
    private val address: WorkspaceAddress,
    private val scope: CoroutineScope,
    /** Its messages are read anyway, for the screen. */
    private val currentId: () -> String?,
    private val changed: () -> Unit,
    private val finished: (String) -> Unit,
) {
    private class Follower(
        val job: Job,
    ) {
        var count = 0
    }

    private val lines = mutableMapOf<String, RoomLine>()

    /** How far each session is, as last heard. */
    private val sizes = MutableStateFlow<Map<String, ChatSize>>(emptyMap())
    private val gate = Semaphore(REQUESTS)
    private val followers = mutableMapOf<String, Follower>()

    private var wanted = emptyList<String>()
    private val tried = mutableMapOf<String, Long>()
    private var filling: Job? = null

    operator fun get(id: String): RoomLine? = lines[id]

    /** What an earlier start of the app saved. */
    fun restore(saved: Map<String, RoomLine>) {
        for ((id, line) in saved) {
            // Old previews were shortened before the hidden prefix was removed.
            if (listOf(line.live, line.settled).any { it?.isHandoffPreview == true }) continue
            if (line.revision > (lines[id]?.revision ?: UNREAD)) lines[id] = line
        }
    }

    fun saved(ids: Collection<String>): Map<String, RoomLine> = lines.filterKeys { it in ids }

    fun forget(ids: Collection<String>) {
        lines -= ids.toSet()
        sizes.value -= ids.toSet()
    }

    fun announce(news: Map<String, ChatSize>) {
        val known = sizes.value
        sizes.value = known + news.filter { (id, size) -> size.revision > (known[id]?.revision ?: UNREAD) }
    }

    /** The live connection says how far a session is, but not how many messages that are. */
    fun moved(revisions: Map<String, Long>): Unit =
        announce(revisions.mapValues { (id, revision) -> ChatSize(revision, sizes.value[id]?.messageCount ?: 0) })

    /** The person's own words, before the server's history has them. */
    fun said(
        id: String,
        words: String,
        at: Instant,
    ) {
        val text = oneLine(words).ifEmpty { return }
        take(
            id,
            RoomLine(
                lines[id]?.revision ?: UNREAD,
                live = text,
                settled = text,
                isPrompt = true,
                at = at.toEpochMilli(),
                completedAt = lines[id]?.completedAt,
            ),
        )
    }

    /** The session was opened, so its messages are here already. */
    fun know(
        id: String,
        transcript: Transcript,
    ) {
        if (transcript.revision <= (lines[id]?.revision ?: UNREAD)) return
        announce(mapOf(id to ChatSize(transcript.revision, transcript.messageCount)))
        read(id, transcript)
    }

    /** Keeps the line of a session current while its row is on screen. */
    suspend fun follow(id: String) {
        val follower = followers.getOrPut(id) { Follower(scope.launch { keepCurrent(id) }) }
        follower.count++
        try {
            awaitCancellation()
        } finally {
            follower.count--
            if (follower.count == 0) {
                followers -= id
                follower.job.cancel()
            }
        }
    }

    private suspend fun keepCurrent(id: String) {
        // A row that only passes by while the list scrolls isn't worth a request.
        delay(SETTLED)
        sizes.map { it[id] }.filterNotNull().distinctUntilChanged().collect {
            var wait = FIRST_WAIT
            while (isBehind(id)) {
                if (id == currentId()) delay(GRACE)
                if (gate.withPermit { read(id) }) break
                delay(wait)
                wait = minOf(wait * 2, LONGEST_WAIT)
            }
            // An agent at work writes all the time.
            delay(PAUSE)
        }
    }

    /**
     * Reads the lines of [ids] too, one after the other, although nobody sees them now: only its last message says when
     * a session was active, and the order of the list depends on that. With none it stops after the one it reads now.
     */
    fun fill(ids: List<String>) {
        wanted = ids
        if (filling?.isActive == true || nextToFill() == null) return
        filling =
            scope.launch {
                delay(HEAD_START)
                while (true) {
                    val id = nextToFill() ?: break
                    tried[id] = sizes.value.getValue(id).revision
                    if (!gate.withPermit { read(id) }) {
                        tried -= id
                        break
                    }
                }
            }
    }

    private fun nextToFill(): String? =
        wanted.firstOrNull { isBehind(it) && it !in followers && tried[it] != sizes.value[it]?.revision }

    private fun isBehind(id: String): Boolean {
        val size = sizes.value[id] ?: return false
        return size.revision > (lines[id]?.revision ?: UNREAD)
    }

    /** False when the server couldn't say now. */
    private suspend fun read(id: String): Boolean {
        if (!isBehind(id)) return true
        var from = maxOf(0, (sizes.value[id]?.messageCount ?: 0) - TAIL)
        repeat(TRIES) {
            val page =
                try {
                    client.messages(ChatAddress(address, id), from until from + TAIL + SPARE)
                } catch (failure: CloudFailure) {
                    return failure.reason != CloudFailure.Reason.Unreachable
                }
            val isTail = page.toIndex >= page.messageCount && (page.rows.size >= TAIL || page.fromIndex == 0)
            if (isTail) {
                announce(mapOf(id to ChatSize(page.revision, page.messageCount)))
                if (page.revision > (lines[id]?.revision ?: UNREAD)) {
                    read(
                        id,
                        Transcript(page.revision, page.messageCount, page.rows, page.turnOpening, page.historyState),
                    )
                }
                return true
            }
            from = maxOf(0, page.messageCount - TAIL)
        }
        return true
    }

    private fun read(
        id: String,
        transcript: Transcript,
    ) {
        val messages = transcript.messages.takeLast(TAIL)
        val line = RoomLine.of(transcript.revision, messages)
        val before = lines[id]
        val end =
            transcript.openings().firstNotNullOfOrNull { message ->
                val turn = TurnRecord.of(message, emptyList())
                turn?.takeIf { it.status?.known == TurnStatus.Completed && !it.isStopped }?.endedAt?.toEpochMilli()
            }
        val seen = before?.completedAt
        if (end != null && seen != null && end > seen) finished(id)
        // A long stretch of thoughts and helpers says nothing new, so what was said before that still counts.
        val live = line.live ?: before?.live.takeIf { messages.isNotEmpty() }
        val settled = line.settled ?: before?.settled.takeIf { messages.isNotEmpty() }
        val isPrompt = if (line.live == null) before?.isPrompt == true else line.isPrompt
        take(
            id,
            line.copy(
                live = live,
                settled = settled,
                isPrompt = isPrompt,
                completedAt =
                    maxOf(
                        seen ?: 0L,
                        end ?: 0L,
                    ),
            ),
        )
    }

    private fun take(
        id: String,
        line: RoomLine,
    ) {
        lines[id] = line
        changed()
    }

    private companion object {
        /** Before the first read. The server counts from 0. */
        const val UNREAD = -1L
        const val TAIL = 20

        /** For what came since the list was read. */
        const val SPARE = 40
        const val TRIES = 3
        const val REQUESTS = 3
        val SETTLED = 150.milliseconds
        val HEAD_START = 400.milliseconds
        val GRACE = 1_500.milliseconds
        val PAUSE = 3.seconds
        val FIRST_WAIT = 2.seconds
        val LONGEST_WAIT = 60.seconds
    }
}
