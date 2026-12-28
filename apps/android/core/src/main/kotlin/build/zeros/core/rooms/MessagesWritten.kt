package build.zeros.core.rooms

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatState
import build.zeros.core.chat.Message
import build.zeros.core.transcripts.withoutHandoff
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.serialization.Serializable
import java.time.Instant
import java.util.IdentityHashMap
import kotlin.coroutines.CoroutineContext

/** One message of a person in a session, to find the place again. */
public data class WrittenMessage(
    val id: String,
    /** Its place in the session, from 0. */
    val index: Int,
    /** On one line. Empty for a message that only carries something. */
    val text: String,
    val photos: Int,
    val files: Int,
    val sentAt: Instant,
)

/** What people wrote in a session, the oldest first, as far as the phone has the session. */
public data class WrittenMessages(
    /** Null while nothing of the session is here. */
    val messages: List<WrittenMessage>? = null,
    /** Nothing older is missing. */
    val isComplete: Boolean = false,
    val isLoadingOlder: Boolean = false,
    /** Why the last read brought nothing. */
    val failure: CloudFailure? = null,
)

/**
 * Follows a session. [Chat.loadOlder] brings what is missing, one page after the other. The messages are read in [work],
 * because a long session has thousands.
 */
public fun Chat.written(work: CoroutineContext = Dispatchers.Default): Flow<WrittenMessages> =
    flow {
        val reader = WrittenReader()
        visible.collect { emit(reader.read(it)) }
    }.distinctUntilChanged()
        .flowOn(work)

/** Every page brings the messages before it again. This reads only the new ones. */
internal class WrittenReader {
    private var known = emptyMap<Message, WrittenMessage?>()

    fun read(state: ChatState): WrittenMessages {
        val transcript = state.transcript
        val all = transcript?.messages?.filter { it.kind == "text" }
        val next = IdentityHashMap<Message, WrittenMessage?>(all.orEmpty().size)
        for (message in all.orEmpty()) next[message] = if (message in known) known[message] else message.written
        known = next
        return WrittenMessages(
            messages = all?.mapNotNull(next::get),
            isComplete = transcript?.isComplete == true,
            isLoadingOlder = state.isLoadingOlder,
            failure = state.failure,
        )
    }
}

/** Null for everything that nobody wrote here, and for a message that says nothing. */
internal val Message.written: WrittenMessage?
    get() {
        val payload =
            try {
                WireJson.decodeFromString(WrittenPayload.serializer(), payload)
            } catch (_: IllegalArgumentException) {
                return null
            }
        // Another agent's message, a note from its session and what Zeros tells the agent of work that it handed on also
        // stand on the side of the person.
        val isOwn =
            payload.role == "user" && payload.localNote == null && payload.localFrom == null &&
                payload.autoAction != "handover-result"
        if (!isOwn || payload.resumeBoundary == true) return null
        val text =
            (payload.displayText ?: payload.text)
                .orEmpty()
                .let { if (payload.retryText == null && payload.displayText == null) it.withoutHandoff() else it }
                .take(LONGEST)
                .replace(SPACE, " ")
                .trim()
        val attachments = payload.attachments.orEmpty()
        if (text.isEmpty() && attachments.isEmpty()) return null
        val photos = attachments.count { it.kind == "image" }
        return WrittenMessage(id, index, text, photos, attachments.size - photos, Instant.ofEpochMilli(createdAt))
    }

/** More than any line shows. */
private const val LONGEST = 500
private val SPACE = Regex("\\s+")

@Serializable
private class WrittenPayload(
    val role: String?,
    val text: String?,
    val displayText: String?,
    val retryText: String? = null,
    val attachments: List<Attachment>?,
    val resumeBoundary: Boolean?,
    val autoAction: String?,
    val localNote: Chat?,
    val localFrom: Chat?,
) {
    @Serializable
    class Attachment(
        val kind: String?,
    )

    /** Only that there is one counts. */
    @Serializable
    class Chat
}
