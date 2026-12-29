package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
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

/** A sender receipt takes precedence. While it is missing, only this phone's own sends identify the viewer. */
internal fun <T> Map<String, T>.senderOf(
    message: String,
    sentIds: Set<String>,
    viewer: T,
    unknown: T,
): T = getOrDefault(message, if (message in sentIds) viewer else unknown)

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
        val receipts = MutableStateFlow<Receipts?>(null)
        val attempt = MutableStateFlow(0)
        var readers = 0
        var reader: Job? = null
    }

    private val known = mutableMapOf<ChatAddress, Known>()

    /** A nameless entry records a confirmed departure. No entry means the person is still unknown. */
    private val people = MutableStateFlow<Map<String, Writer>?>(null)
    private val unconfirmed = mutableSetOf<String>()
    private var recent: Job? = null
    private var readingMembers: Job? = null

    internal class Mine(
        private val viewerId: String,
        private val senders: Map<String, String?>,
        private val sentIds: Set<String>,
        val isComplete: Boolean,
        val failure: CloudFailure?,
    ) {
        operator fun contains(id: String): Boolean = senders.senderOf(id, sentIds, viewerId, null) == viewerId
    }

    private data class Receipts(
        val writers: Map<String, String?>,
        val failure: CloudFailure? = null,
        val pending: Boolean = false,
    )

    fun mine(
        chat: Chat,
        sentIds: Flow<Set<String>?>,
    ): Flow<Mine> =
        byPerson(chat).combine(sentIds) { result, local ->
            Mine(
                viewerId,
                result.writers.filterValues { it != null },
                local.orEmpty(),
                !result.pending && result.failure == null,
                result.failure,
            )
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
            .mapNotNull { result ->
                result.writers.takeUnless {
                    it.isEmpty() &&
                        (result.pending || result.failure != null)
                }
            }.distinctUntilChanged()
            .transformLatest { receipts ->
                // The receipt alone settles ownership, even while a name is unavailable.
                emit(receipts)
                readMembers(receipts.values.filterNotNull())
            }.combine(people) { receipts, members ->
                buildMap {
                    for ((message, id) in receipts) {
                        if (id == viewerId) {
                            if (includeViewer) put(message, Writer(null, isViewer = true))
                        } else if (id != null) {
                            members?.get(id)?.let { put(message, it) }
                        }
                    }
                }
            }.distinctUntilChanged()
            .flowOn(scope.coroutineContext.minusKey(Job))

    fun name(id: String): Flow<String?> =
        flow {
            emit(people.value?.get(id)?.name)
            readMembers(listOf(id))
            emitAll(people.map { it?.get(id)?.name })
        }.distinctUntilChanged().flowOn(scope.coroutineContext.minusKey(Job))

    /** The last list remains on screen while the app checks for departures or new names. */
    fun refresh() {
        scope.launch {
            if (people.value != null && recent?.isActive != true && readingMembers?.isActive != true) {
                updateMembers(emptyList())
            }
        }
    }

    fun retrySenders(chat: Chat) {
        scope.launch {
            val current = known[chat.address] ?: return@launch
            if (current.receipts.value?.failure != null) current.attempt.value++
        }
    }

    /** The sheet and the bubbles share the same lookup, including a retry from either screen. */
    private fun byPerson(chat: Chat): Flow<Receipts> =
        flow {
            val current = known.getOrPut(chat.address, ::Known)
            if (current.readers++ == 0) {
                current.reader = scope.launch { current.follow(chat) }
            }
            try {
                emitAll(current.receipts.filterNotNull())
            } finally {
                if (--current.readers == 0) {
                    current.reader?.cancel()
                    current.reader = null
                    current.receipts.value = null
                }
            }
        }.flowOn(scope.coroutineContext.minusKey(Job))

    private suspend fun Known.follow(chat: Chat) {
        chat.visible
            .mapNotNull { it.transcript }
            .map { asked(it) }
            .distinctUntilChanged()
            .combine(attempt) { ids, _ -> ids }
            .collectLatest { ids ->
                if (ids.any { it !in writers }) {
                    receipts.value = Receipts(writers.toMap(), pending = true)
                }
                while (true) {
                    try {
                        reading.withLock { read(chat.address, this@follow, ids) }
                        break
                    } catch (failure: CloudFailure) {
                        receipts.value = Receipts(writers.toMap(), failure)
                        delay(RETRY)
                    }
                }
                receipts.value = Receipts(writers.toMap())
            }
    }

    private suspend fun <T> retry(read: suspend () -> T): T {
        while (true) {
            try {
                return read()
            } catch (_: CloudFailure) {
                delay(RETRY)
            }
        }
    }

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
    }

    private suspend fun readMembers(ids: List<String>) {
        val others = ids.filterNot { it == viewerId }
        if (others.isEmpty()) return
        while (true) {
            val missing = others.filterNot(people.value.orEmpty()::containsKey)
            val last = recent
            val reading = readingMembers
            when {
                last?.isActive == true && missing.isEmpty() -> return
                reading?.isActive == true -> reading.join()
                last?.isActive == true && missing.all { it in unconfirmed } -> last.join()
                else -> updateMembers(missing).join()
            }
        }
    }

    /** A second message may replace the first lookup's collector while the directory is still on its way. */
    private fun updateMembers(missing: List<String>): Job =
        scope
            .launch {
                try {
                    val members = client.members(organizationId)
                    people.value =
                        buildMap {
                            for (id in people.value.orEmpty().keys + missing + unconfirmed) put(id, Writer(null))
                            for (member in members) put(member.id, member.writer)
                        }
                    unconfirmed.clear()
                } catch (_: CloudFailure) {
                    // Keep the last names. An unavailable directory cannot establish that someone left.
                    unconfirmed.addAll(missing)
                }
                recent?.cancel()
                recent = scope.launch { delay(3.minutes) }
            }.also { readingMembers = it }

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
                name?.trim()?.ifEmpty { null } ?: email?.substringBefore('@')?.takeUnless(String::isBlank),
                picture?.takeIf { it.startsWith("https://") || it.startsWith("data:image/") },
            )
    }
}
