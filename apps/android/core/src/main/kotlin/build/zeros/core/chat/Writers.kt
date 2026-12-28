package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** A confirmed message writer. */
public data class Writer(
    /** Null for the viewer or a person who isn't in the organization any more. */
    val name: String?,
    val picture: String? = null,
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
        val reading = Mutex()
    }

    private val known = mutableMapOf<ChatAddress, Known>()

    /** The complete directory, or null until the first successful read. */
    private val people = MutableStateFlow<Map<String, Writer>?>(null)
    private var recent: Job? = null

    private val readingMembers = Mutex()

    internal data class Mine(
        val ids: Set<String>,
        val failure: CloudFailure?,
    )

    private data class Receipts(
        val writers: Map<String, String?>,
        val failure: CloudFailure? = null,
    )

    /** A missing receipt never means that the viewer wrote the message. */
    fun mine(chat: Chat): Flow<Mine> =
        byPerson(chat).map { result ->
            Mine(result.writers.filterValues { it == viewerId }.keys, result.failure)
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

    @OptIn(ExperimentalCoroutinesApi::class)
    fun of(
        chat: Chat,
        includeViewer: Boolean = false,
    ): Flow<Map<String, Writer>> =
        byPerson(chat)
            .mapNotNull { result -> result.writers.takeUnless { it.isEmpty() && result.failure != null } }
            .transformLatest { receipts ->
                // The receipt alone settles ownership, even while a name is unavailable.
                emit(receipts)
                retry { readMembers(receipts.values.filterNotNull()) }
            }.combine(people) { receipts, members ->
                buildMap {
                    for ((message, id) in receipts) {
                        if (id == viewerId) {
                            if (includeViewer) put(message, Writer(null, isViewer = true))
                        } else if (id != null && members != null) {
                            put(message, members[id] ?: Writer(null))
                        }
                    }
                }
            }.distinctUntilChanged()
            .flowOn(scope.coroutineContext.minusKey(Job))

    fun name(id: String): Flow<String?> =
        flow {
            emit(people.value?.get(id)?.name)
            retry { readMembers(listOf(id)) }
            emitAll(people.map { it?.get(id)?.name })
        }.distinctUntilChanged().flowOn(scope.coroutineContext.minusKey(Job))

    /** The last list remains on screen while the app checks for departures or new names. */
    fun refresh() {
        scope.launch {
            readingMembers.withLock {
                if (people.value == null || recent?.isActive == true) return@withLock
                try {
                    updateMembers()
                } catch (_: CloudFailure) {
                    // Another visit can try again.
                }
            }
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private fun byPerson(chat: Chat): Flow<Receipts> =
        chat.forWriters
            .filterNotNull()
            .map { known.getOrPut(chat.address, ::Known).asked(it) }
            .distinctUntilChanged()
            .transformLatest { ids ->
                val known = known.getValue(chat.address)
                while (true) {
                    try {
                        known.reading.withLock { read(chat.address, known, ids) }
                        break
                    } catch (failure: CloudFailure) {
                        emit(Receipts(known.writers.toMap(), failure))
                        delay(RETRY)
                    }
                }
                emit(Receipts(known.writers.toMap()))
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
            val members = people.value
            if (ids.none { it != viewerId && (members == null || it !in members) }) return@withLock
            if (members != null && recent?.isActive == true) return@withLock
            if (members == null) recent?.join()
            updateMembers()
        }

    private suspend fun updateMembers() {
        try {
            people.value = client.members(organizationId).associate { it.id to it.writer }
        } finally {
            currentCoroutineContext().ensureActive()
            recent = scope.launch { delay(3.minutes) }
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
