package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** Someone else who wrote a message. */
public data class Writer(
    /** Null for a person who isn't in the organization any more. */
    val name: String?,
    val picture: String? = null,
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
        val reading = Mutex()
    }

    private val known = mutableMapOf<ChatAddress, Known>()

    /** By account. Null for one that isn't in the organization. */
    private val people = mutableMapOf<String, Writer?>()

    private val readingMembers = Mutex()

    /** A missing receipt never means that the viewer wrote the message. */
    fun mine(chat: Chat): Flow<Set<String>> =
        byPerson(chat) { known ->
            known.writers.filterValues { it == viewerId }.keys
        }

    /** A parked plan no longer has a live turn to tell us who asked. */
    suspend fun isMine(
        chat: ChatAddress,
        turn: String,
    ): Boolean =
        retry {
            val known = known.getOrPut(chat, ::Known)
            known.reading.withLock { read(chat, known, listOf(turn)) }
            known.writers[turn] == viewerId
        }

    fun of(chat: Chat): Flow<Map<String, Writer>> =
        byPerson(chat) { known ->
            readMembers(known.writers.values.filterNotNull())
            others(known)
        }

    fun name(id: String): Flow<String?> =
        flow {
            retry { readMembers(listOf(id)) }
            emit(people[id]?.name)
        }.flowOn(scope.coroutineContext.minusKey(Job))

    @OptIn(ExperimentalCoroutinesApi::class)
    private fun <T> byPerson(
        chat: Chat,
        select: suspend (Known) -> T,
    ): Flow<T> =
        chat.state
            .mapNotNull { it.transcript }
            .distinctUntilChanged()
            .transformLatest { transcript ->
                val known = known.getOrPut(chat.address, ::Known)
                val ids = known.asked(transcript)
                val result =
                    retry {
                        known.reading.withLock { read(chat.address, known, ids) }
                        select(known)
                    }
                emit(result)
            }.distinctUntilChanged()
            .flowOn(scope.coroutineContext.minusKey(Job))

    private suspend fun <T> retry(read: suspend () -> T): T {
        while (true) {
            try {
                return read()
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
    }

    private suspend fun readMembers(ids: List<String>) =
        readingMembers.withLock {
            val missing = ids.filter { it != viewerId && it !in people }
            if (missing.isEmpty()) return@withLock
            val members = client.members(organizationId)
            people.clear()
            missing.forEach { people[it] = null }
            members.forEach { people[it.id] = it.writer }
        }

    private fun others(known: Known): Map<String, Writer> =
        buildMap {
            for ((message, writer) in known.writers) {
                if (writer != null && writer != viewerId) put(message, people[writer] ?: Writer(null))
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
        @SerialName("avatar_url")
        val picture: String? = null,
    ) {
        val writer: Writer get() =
            Writer(
                name?.trim()?.ifEmpty { null } ?: email?.substringBefore('@'),
                picture?.takeIf { it.startsWith("https://") || it.startsWith("data:image/") },
            )
    }
}
