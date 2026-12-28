package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.transformLatest
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** A confirmed message writer. */
public data class Writer(
    /** Null for the viewer or a person who isn't in the organization any more. */
    val name: String?,
    val isViewer: Boolean = false,
)

/**
 * Who wrote the messages in the shared workspaces of one organization. The messages themselves don't say it. Everything
 * here runs on the one thread of [scope].
 */
internal class Writers(
    private val organizationId: String,
    private val viewerId: String,
    private val client: CloudClient,
    private val scope: CoroutineScope,
) {
    /** What the server said of the messages of one session. */
    private class Known {
        /** Whether the message [id][Message.id] is a person's. */
        val isByPerson = mutableMapOf<String, Boolean>()

        /** The account of its writer. Null where the server doesn't know it, which is final. */
        val writers = mutableMapOf<String, String?>()
    }

    private val known = mutableMapOf<ChatAddress, Known>()

    /** By account. Null for one that isn't in the organization. */
    private val people = mutableMapOf<String, Writer?>()

    /** Send receipts can identify a writer before the message arrives in history. */
    @OptIn(ExperimentalCoroutinesApi::class)
    fun of(
        chat: Chat,
        includeViewer: Boolean = false,
    ): Flow<Map<String, Writer>> =
        chat.forWriters
            .filterNotNull()
            .map { known.getOrPut(chat.address, ::Known).asked(it) }
            .distinctUntilChanged()
            .transformLatest { ids ->
                val known = known.getValue(chat.address)
                while (true) {
                    try {
                        read(chat.address, known, ids)
                        break
                    } catch (_: CloudFailure) {
                        delay(RETRY)
                    }
                }
                emit(authors(known, includeViewer))
            }.distinctUntilChanged()
            .flowOn(scope.coroutineContext.minusKey(Job))

    /** A missing member after a successful read has left. A failed read gives no name. */
    suspend fun names(ids: Set<String>): Map<String, Writer> {
        if (ids.isEmpty()) return emptyMap()
        while (true) {
            try {
                val members = client.members(organizationId).associateBy { it.id }
                return ids.associateWith { members[it]?.writer ?: Writer(null) }
            } catch (_: CloudFailure) {
                delay(RETRY)
            }
        }
    }

    private fun Known.asked(transcript: Transcript): List<String> {
        val messages = transcript.messages.filter { isByPerson.getOrPut(it.id) { it.isByPerson } }
        return listOfNotNull(transcript.opening?.id) + messages.map { it.id }
    }

    private suspend fun read(
        chat: ChatAddress,
        known: Known,
        ids: List<String>,
    ) {
        for (part in ids.filter { it !in known.writers }.distinct().chunked(MOST)) {
            val senders = client.senders(chat, part)
            part.forEach { known.writers[it] = senders[it]?.userId }
        }
        val missing = ids.mapNotNull { known.writers[it] }.filter { it != viewerId && it !in people }
        if (missing.isEmpty()) return
        val members = client.members(organizationId)
        missing.forEach { people[it] = null }
        members.forEach { people[it.id] = it.writer }
    }

    private fun authors(
        known: Known,
        includeViewer: Boolean,
    ): Map<String, Writer> =
        buildMap {
            for ((message, writer) in known.writers) {
                if (writer == viewerId) {
                    if (includeViewer) put(message, Writer(null, isViewer = true))
                } else if (writer != null) {
                    put(message, people[writer] ?: Writer(null))
                }
            }
        }

    private companion object {
        /** The most messages that the server takes in one question. */
        const val MOST = 200
        val RETRY: Duration = 30.seconds
    }
}

/** The answer to `messages.senders`. */
@Serializable
internal class SendersReply(
    val senders: Map<String, Sender?>,
) {
    @Serializable
    class Sender(
        val userId: String,
    )
}

/** `GET /v1/organizations/{id}/members`. */
@Serializable
internal class MembersReply(
    val members: List<Member>,
) {
    @Serializable
    class Member(
        val id: String,
        val email: String?,
        @SerialName("display_name")
        val name: String?,
    ) {
        val writer: Writer get() =
            Writer(name?.trim()?.ifEmpty { null } ?: email?.substringBefore('@')?.takeUnless(String::isBlank))
    }
}
