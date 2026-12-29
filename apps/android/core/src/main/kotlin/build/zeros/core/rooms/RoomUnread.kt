package build.zeros.core.rooms

import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import java.time.Clock

/**
 * The sessions of one organization whose agent finished while nobody looked. Only this phone knows them, so they are
 * kept here, for all workspaces at once: one that isn't open has to be heard of too. Everything runs on the thread of
 * [scope].
 */
public class RoomUnread(
    account: AccountKey,
    organizationId: String,
    saved: SavedReads,
    private val scope: CoroutineScope,
    clock: Clock = Clock.systemUTC(),
) {
    private val owner = SavedReadOwner.Organization(organizationId)
    private val saves = OrderedSaves(account, saved, scope, clock)
    private var heard = emptyMap<String, Map<String, LiveState>>()
    private var shown: RoomPlace? = null
    private var unread = UnreadRooms()

    /** What to do with the copy of an earlier start once it is read. */
    private val gone = mutableListOf<(UnreadRooms) -> UnreadRooms>()
    private var isRestored = false

    private val mutableRooms = MutableStateFlow<Map<String, Set<String>>>(emptyMap())

    /** By lowercase ID of the workspace. */
    public val rooms: StateFlow<Map<String, Set<String>>> = mutableRooms.asStateFlow()

    private val restoring =
        scope.launch {
            val copy = saved.read(account, owner, NAME)?.let { decoded(it.value) } ?: UnreadRooms()
            val restored = gone.fold(unread.after(copy, heard, shown)) { all, change -> change(all) }
            isRestored = true
            gone.clear()
            unread = restored
            mutableRooms.value = restored.byWorkspace
            if (restored != copy) save()
        }

    internal suspend fun restored(): Unit = restoring.join()

    /** What the live connection says now. A workspace that is missing isn't heard of, which is never the same as idle. */
    public fun heard(turns: Map<String, Map<String, LiveState>>) {
        scope.launch {
            val news = turns.filter { (id, chats) -> heard[id] != chats }
            heard = heard + news
            take(news.entries.fold(unread) { all, (id, chats) -> all.heard(id, chats, shown) })
        }
    }

    /** The access to the workspace ended. */
    public fun remove(workspaceId: String) {
        val id = workspaceId.lowercase()
        scope.launch {
            heard = heard - id
            forget { it.forgetWorkspace(id) }
        }
    }

    /** The session is on screen, so it is read. With null, none of the workspace is. */
    internal fun show(
        workspaceId: String,
        chatId: String?,
    ) {
        val id = workspaceId.lowercase()
        scope.launch {
            val next = chatId?.let { RoomPlace(id, it) }
            if (next == shown || (next == null && shown?.workspaceId != id)) return@launch
            shown = next
            if (next != null) take(unread.read(next))
        }
    }

    /** The saved history advanced while this phone could not follow the live turn. */
    internal fun finished(
        workspaceId: String,
        chatId: String,
    ) {
        scope.launch {
            val place = RoomPlace(workspaceId.lowercase(), chatId)
            if (place != shown && place !in unread) take(unread.add(place))
        }
    }

    /** It stays unread on screen too, until it is shown again. */
    internal fun mark(
        workspaceId: String,
        chatId: String,
    ) {
        scope.launch { take(unread.add(RoomPlace(workspaceId.lowercase(), chatId))) }
    }

    /** It was closed or deleted. */
    internal fun forget(
        workspaceId: String,
        chatId: String,
    ) {
        scope.launch { forget { it.forget(RoomPlace(workspaceId.lowercase(), chatId)) } }
    }

    private fun forget(change: (UnreadRooms) -> UnreadRooms) {
        if (!isRestored) gone += change
        take(change(unread))
    }

    private fun take(next: UnreadRooms) {
        if (next == unread) return
        unread = next
        mutableRooms.value = next.byWorkspace
        if (isRestored) save()
    }

    private fun save(): Unit = saves.save(owner, NAME, WireJson.encodeToString(unread))

    private fun decoded(value: String): UnreadRooms? =
        try {
            WireJson.decodeFromString<UnreadRooms>(value)
        } catch (_: SerializationException) {
            null
        }

    private companion object {
        const val NAME = "rooms.unread"
    }
}

@Serializable
internal data class RoomPlace(
    /** In lowercase. */
    val workspaceId: String,
    val chatId: String,
)

/**
 * The sessions at work are kept beside the unread ones, so one that finished while the app heard nothing counts once its
 * workspace is heard of again.
 */
@Serializable
internal data class UnreadRooms(
    private val atWork: Map<String, Set<String>> = emptyMap(),
    /** The oldest first. */
    private val unread: List<RoomPlace> = emptyList(),
) {
    val byWorkspace: Map<String, Set<String>>
        get() = unread.groupBy({ it.workspaceId }, { it.chatId }).mapValues { it.value.toSet() }

    operator fun contains(place: RoomPlace): Boolean = place in unread

    /** [chats] are all sessions of the workspace that aren't idle. */
    fun heard(
        workspaceId: String,
        chats: Map<String, LiveState>,
        shown: RoomPlace?,
    ): UnreadRooms {
        val before = atWork[workspaceId].orEmpty()
        // A turn that waits for an answer hasn't finished, and neither has one with a message in the queue behind it.
        val now =
            chats.filterValues { it == LiveState.Working || it == LiveState.Waiting }.keys +
                before.filter { chats[it] == LiveState.Queued }
        // What Stop ends isn't finished.
        val finished = (before - now).filter { chats[it] != LiveState.Stopping }.map { RoomPlace(workspaceId, it) }
        val heard = copy(atWork = if (now.isEmpty()) atWork - workspaceId else atWork + (workspaceId to now))
        return finished.filter { it != shown }.fold(heard, UnreadRooms::add)
    }

    fun add(place: RoomPlace): UnreadRooms = copy(unread = (unread - place + place).takeLast(MAX))

    fun read(place: RoomPlace): UnreadRooms = copy(unread = unread - place)

    fun forget(place: RoomPlace): UnreadRooms {
        val left = atWork[place.workspaceId].orEmpty() - place.chatId
        val others = atWork - place.workspaceId
        return copy(atWork = if (left.isEmpty()) others else others + (place.workspaceId to left)).read(place)
    }

    fun forgetWorkspace(id: String): UnreadRooms =
        copy(atWork = atWork - id, unread = unread.filterNot { it.workspaceId == id })

    /** What an earlier start of the app saved, with everything this one has [heard] since on top. */
    fun after(
        saved: UnreadRooms,
        heard: Map<String, Map<String, LiveState>>,
        shown: RoomPlace?,
    ): UnreadRooms {
        val both = unread.fold(saved, UnreadRooms::add)
        val all = heard.entries.fold(both) { all, (id, chats) -> all.heard(id, chats, shown) }
        return if (shown == null) all else all.read(shown)
    }

    internal companion object {
        /** As on the Mac. */
        const val MAX = 256
    }
}
