package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.WorkspaceAddress
import build.zeros.core.chat.ChatAddress
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/**
 * The changes in every workspace of the account. They stay when the person goes to another organization, so one that was
 * begun there still ends, and who comes back meanwhile finds it.
 */
internal class AccountEdits(
    private val client: CloudClient,
    /** The one of the account. */
    private val scope: CoroutineScope,
) {
    private val opened = HashMap<WorkspaceAddress, RoomEdits>()

    /** Always the same one for a workspace. */
    fun open(address: WorkspaceAddress): RoomEdits =
        synchronized(opened) { opened.getOrPut(address) { RoomEdits(client, address, scope) } }
}

/**
 * Names and closings that this phone changed. They show at once, and until a list that was asked for later has them
 * too, because an older answer still has what was before.
 */
internal class RoomEdits(
    private val client: CloudClient,
    private val address: WorkspaceAddress,
    private val scope: CoroutineScope,
) {
    private var changed: () -> Unit = {}

    private class Edit<T>(
        val value: T,
        var before: Edit<T>?,
    ) {
        /** Its place among the requests, once the server has it. */
        var takenAt: Int? = null
    }

    private class Closing(
        val closed: Boolean,
        var at: Long? = null,
    )

    private class Title(
        var name: String,
    )

    private val titles = mutableMapOf<String, Edit<Title>>()
    private val closings = mutableMapOf<String, Edit<Closing>>()

    /** The server keeps what comes last, so the changes of one session go one after the other. */
    private val lanes = mutableMapOf<String, Mutex>()
    private var requests = 0

    /** Tells [changed] of each change until it is cancelled. Only the last one who asks is told. */
    suspend fun tell(changed: () -> Unit) {
        this.changed = changed
        try {
            awaitCancellation()
        } finally {
            if (this.changed === changed) this.changed = {}
        }
    }

    fun title(id: String): String? = titles[id]?.value?.name

    fun isClosed(id: String): Boolean? = closings[id]?.value?.closed

    fun closedAt(
        id: String,
        reported: Long?,
    ): Long? {
        val closing = closings[id]?.value ?: return reported
        return closing.at
    }

    /** For a list that is asked for now. */
    fun nextRequest(): Int = ++requests

    /** The list that was asked for with [request] is here. */
    fun listed(request: Int) {
        titles.values.removeAll { (it.takenAt ?: request) < request }
        closings.values.removeAll { (it.takenAt ?: request) < request }
    }

    /** Null when the server has the name, or when a later change took its place. */
    suspend fun rename(
        id: String,
        title: String,
        isPatient: Boolean = false,
        onlyIfUntitled: Boolean = false,
    ): CloudFailure? {
        val next = Title(title)
        return change(id, titles, next) { isWanted ->
            val request = EditRequest(title = title, onlyIfUntitled = true.takeIf { onlyIfUntitled })
            val send = suspend { client.edit(ChatAddress(address, id), request) }
            val reply = if (isPatient) patiently(isWanted, send) else send()
            if (reply.applied == false) {
                next.name = reply.chat.title
                if (isWanted()) changed()
            }
            true
        }
    }

    suspend fun reopen(id: String): CloudFailure? =
        change(id, closings, Closing(false)) { isWanted ->
            patiently(isWanted) { client.edit(ChatAddress(address, id), EditRequest(archived = false)) }
            true
        }

    /** With [stopsAgent] its turn is ended first. That takes a moment, and until then the server refuses to close it. */
    suspend fun close(
        id: String,
        stopsAgent: Boolean,
        isIdle: suspend () -> Unit,
    ): CloudFailure? {
        val closing = Closing(true)
        return change(id, closings, closing) { isWanted ->
            val chat = ChatAddress(address, id)
            if (stopsAgent) client.stop(chat)
            var tries = if (stopsAgent) STOP_TRIES else 1
            while (isWanted()) {
                tries--
                if (stopsAgent) isIdle()
                try {
                    closing.at = client.edit(chat, EditRequest(archived = true)).chat.closedAt
                    if (isWanted()) changed()
                    return@change true
                } catch (failure: CloudFailure) {
                    if (failure.code != BUSY || tries <= 0) throw failure
                }
            }
            false
        }
    }

    private suspend fun <T> change(
        id: String,
        edits: MutableMap<String, Edit<T>>,
        value: T,
        /** False when it wasn't sent, because nobody wants it any more. */
        send: suspend (isWanted: () -> Boolean) -> Boolean,
    ): CloudFailure? {
        val edit = Edit(value, edits[id])
        edits[id] = edit
        changed()
        val sent = scope.async(start = CoroutineStart.UNDISPATCHED) { carryOut(id, edits, edit, send) }
        return sent.await()
    }

    private suspend fun <T> carryOut(
        id: String,
        edits: MutableMap<String, Edit<T>>,
        edit: Edit<T>,
        send: suspend (isWanted: () -> Boolean) -> Boolean,
    ): CloudFailure? =
        lanes.getOrPut(id, ::Mutex).withLock {
            val isWanted = { edits[id] === edit }
            if (!isWanted()) return@withLock null
            try {
                if (send(isWanted)) {
                    edit.takenAt = nextRequest()
                    edit.before = null
                }
                null
            } catch (failure: CloudFailure) {
                if (!isWanted()) return@withLock null
                val last = generateSequence(edit.before) { it.before }.firstOrNull { it.takenAt != null }
                if (last == null) edits -= id else edits[id] = last
                changed()
                failure
            }
        }

    internal companion object {
        const val BUSY = "session_busy"

        /** About half a minute. */
        private const val STOP_TRIES = 20
    }
}

private val FIRST_WAIT: Duration = 1.seconds
private val LONGEST_WAIT: Duration = 30.seconds
private val PATIENCE: Duration = 120.seconds

/** Asks again while the server can't be reached, for two minutes, as the Mac does. */
internal suspend fun <T> patiently(
    isWanted: () -> Boolean = { true },
    request: suspend () -> T,
): T {
    var wait = FIRST_WAIT
    var waited = Duration.ZERO
    while (true) {
        try {
            return request()
        } catch (failure: CloudFailure) {
            val isOver = failure.reason != CloudFailure.Reason.Unreachable || waited >= PATIENCE || !isWanted()
            if (isOver) throw failure
        }
        delay(wait)
        waited += wait
        wait = minOf(wait * 2, LONGEST_WAIT)
    }
}
