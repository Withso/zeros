package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceAddress
import build.zeros.core.home.folded
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import java.time.Instant
import kotlin.time.Duration.Companion.milliseconds

/** A session with a message that has the words in it. */
public data class RoomHit(
    val room: Room,
    val messageId: String,
    /** The line of the message with the first word. */
    val line: String,
    val at: Instant,
)

public data class RoomSearchState(
    /** As [RoomSearch.words] gives them. */
    val words: String = "",
    /** The open and closed sessions that have the words in their name. */
    val rooms: List<Room> = emptyList(),
    /** One for each session, the newest message first. */
    val hits: List<RoomHit> = emptyList(),
    /** The messages are being searched. */
    val isSearching: Boolean = false,
    /** Why the messages couldn't be searched. */
    val failure: CloudFailure? = null,
) {
    val isEmpty: Boolean get() = rooms.isEmpty() && hits.isEmpty()

    /** The workspace has more messages than the server can search. */
    val isTooLarge: Boolean get() = failure?.status == TOO_LARGE

    private companion object {
        const val TOO_LARGE = 413
    }
}

/**
 * Finds sessions of one workspace by their name and by what was written in them. The names are here already. For the
 * messages the server is asked, once the person stops typing.
 */
public class RoomSearch(
    private val client: CloudClient,
    private val address: WorkspaceAddress,
    private val rooms: StateFlow<RoomsState>,
    private val scope: CoroutineScope,
) {
    private data class Question(
        val words: String,
        val number: Int = 0,
    )

    private class Hit(
        val chatId: String,
        val messageId: String,
        val line: String,
        val at: Long,
    )

    private val question = MutableStateFlow(Question(""))
    private var hits = emptyList<Hit>()
    private var isSearching = false
    private var failure: CloudFailure? = null

    private val mutableState = MutableStateFlow(RoomSearchState())
    public val state: StateFlow<RoomSearchState> = mutableState.asStateFlow()

    init {
        scope.launch { question.collectLatest { search(it.words) } }
        scope.launch { rooms.collect { publish() } }
    }

    /** Only the last words count: what comes in for earlier ones is dropped. */
    public fun ask(text: String) {
        scope.launch {
            val next = words(text)
            if (next != question.value.words) question.value = Question(next)
        }
    }

    /** Asks for the same words once more. */
    public fun again() {
        scope.launch { question.value = question.value.let { it.copy(number = it.number + 1) } }
    }

    private suspend fun search(words: String) {
        val isLongEnough = words.codePointCount(0, words.length) >= FEWEST
        failure = null
        isSearching = isLongEnough
        // The hits of the words before stay until the next ones are here, so the list doesn't blink with each letter.
        if (!isLongEnough) hits = emptyList()
        publish()
        if (!isLongEnough) return
        delay(PAUSE)
        try {
            hits =
                client
                    .search(
                        address,
                        words,
                        MOST_HITS,
                    ).sortedByDescending { it.createdAt }
                    .mapNotNull {
                        val fields = fields(it.payload)
                        val text = fields?.visibleText() ?: fields?.text("title").orEmpty()
                        val original = fields?.text("text")
                        if (original != null && original != text) {
                            val visible = text.folded()
                            if (words.split(' ').any { it.folded() !in visible }) return@mapNotNull null
                        }
                        Hit(it.chatId, it.msgId, matchingLine(text, words), it.createdAt)
                    }.distinctBy { it.chatId }
        } catch (failed: CloudFailure) {
            hits = emptyList()
            failure = failed
        }
        isSearching = false
        publish()
    }

    private fun publish() {
        val now = rooms.value
        val words = question.value.words
        mutableState.value =
            RoomSearchState(
                words = words,
                rooms = now.named(words),
                hits =
                    hits.mapNotNull { hit ->
                        now.room(hit.chatId)?.let { RoomHit(it, hit.messageId, hit.line, Instant.ofEpochMilli(hit.at)) }
                    },
                isSearching = isSearching,
                failure = failure,
            )
    }

    public companion object {
        private val SPACES = Regex("\\s+")
        private val PAUSE = 250.milliseconds
        private const val FEWEST = 3
        private const val MOST_HITS = 50

        /** What the server takes at most, and more than anyone types. */
        private const val MOST_WORDS = 64
        private const val LONGEST = 1_000

        /** What is searched for the [text] that somebody typed. */
        public fun words(text: String): String =
            text
                .trim()
                .split(SPACES)
                .take(MOST_WORDS)
                .joinToString(" ")
                .cut(LONGEST)
    }
}

private const val LONGEST_LINE = 120

/** From here on the first word would be cut off in a narrow row. */
private const val FAR = 40
private const val BEFORE = 30

/** The line of [text] with the first of [words], from shortly before it. */
internal fun matchingLine(
    text: String,
    words: String,
): String {
    val word = words.trim().substringBefore(' ').folded()
    val lines = plainLines(text).toList()
    val line = lines.firstOrNull { word in it.folded() } ?: lines.firstOrNull().orEmpty()
    val at = line.folded().indexOf(word)
    var start = if (at > FAR) minOf(at - BEFORE, line.length) else 0
    if (start in 1 until line.length && line[start].isLowSurrogate()) start--
    val rest = line.substring(start)
    return (if (start > 0) "…" else "") + rest.cut(LONGEST_LINE) + (if (rest.length > LONGEST_LINE) "…" else "")
}
