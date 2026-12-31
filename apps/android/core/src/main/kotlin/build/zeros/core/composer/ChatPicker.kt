package build.zeros.core.composer

import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.WorkspaceAddress
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.ChatAddress
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.HomeContent
import build.zeros.core.home.HomeState
import build.zeros.core.home.OrganizationHome
import build.zeros.core.known
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomCopy
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.SessionRights
import build.zeros.core.rooms.WorkspaceRooms
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.SerializationException
import java.time.Instant
import kotlin.time.Duration.Companion.seconds

/** The chats available for the current picker, grouped by workspace. */
public data class WritableChats(
    /** The workspace that was active last comes first. Null while nothing is known, which is never none. */
    val groups: List<Group>? = null,
    /** Some couldn't be read. What is here is from earlier. */
    val hasFailed: Boolean = false,
    val isBusy: Boolean = false,
) {
    public data class Group(
        val workspace: Workspace,
        /** The ones that work first, then the one that was active last. */
        val chats: List<Room>,
    )
}

/**
 * Finds a chat for something, in all workspaces of [home]. The server has one list for each workspace, so only the
 * last few are read at first, and the others once the person searches.
 */
public class ChatPicker(
    private val home: OrganizationHome,
    /** For a transcript, reading is enough. The current workspace has its own group. */
    private val readingFrom: String? = null,
) {
    private val isSearching = MutableStateFlow(false)

    /** How often the person asked for another try. */
    private val tries = MutableStateFlow(0)

    /** Every letter of the person can come here. The names are searched by whoever shows them. */
    public fun search(words: String) {
        isSearching.value = words.isNotBlank()
    }

    /** What couldn't be read is read again. */
    public fun again() {
        tries.update { it + 1 }
    }

    /** Reads as long as someone collects it. */
    @OptIn(ExperimentalCoroutinesApi::class)
    public val chats: Flow<WritableChats> =
        channelFlow {
            // How the reading of each workspace ended.
            val ends = MutableStateFlow<Map<String, Boolean>>(emptyMap())
            launch { read(ends) }
            combine(home.state, isSearching, ends, ::Triple)
                .flatMapLatest { (state, isSearching, ends) -> shown(state, isSearching, ends) }
                .distinctUntilChanged()
                .collect(::send)
        }

    private suspend fun read(ends: MutableStateFlow<Map<String, Boolean>>): Unit =
        coroutineScope {
            val gate = Semaphore(AT_ONCE)
            val asked = mutableSetOf<String>()
            var last = 0
            combine(home.state, isSearching, tries) { state, isSearching, tries ->
                state.available(isSearching).map { it.id } to tries
            }.distinctUntilChanged()
                .collect { (ids, tries) ->
                    if (tries != last) {
                        last = tries
                        if (home.state.value.isMissed) launch { home.refresh() }
                        val failed = ends.value.filterValues { !it }.keys
                        asked -= failed
                        ends.update { it - failed }
                    }
                    for (id in ids.filter(asked::add)) {
                        launch {
                            val isRead = gate.withPermit { home.rooms.open(id).refresh() }
                            ends.update { it + (id to isRead) }
                        }
                    }
                }
        }

    private fun HomeState.available(isSearching: Boolean): List<Workspace> =
        rows
            // Someone else's, which this account doesn't follow, is found only by its name.
            .filter { (isSearching || it.owner != null) && it.workspace.isAvailable() }
            .take(
                if (!isSearching) {
                    FIRST
                } else if (readingFrom == null) {
                    MOST
                } else {
                    Int.MAX_VALUE
                },
            ).map { it.workspace }

    private fun Workspace.isAvailable(): Boolean {
        if (readingFrom == null) return isWritable(home)
        return organizationId == home.organizationId && !id.equals(readingFrom, true) &&
            access(home.viewerId) is WorkspaceAccess.Available &&
            state.known != WorkspaceState.Deleting && state.known != WorkspaceState.Deleted
    }

    private fun shown(
        state: HomeState,
        isSearching: Boolean,
        ends: Map<String, Boolean>,
    ): Flow<WritableChats> {
        val all = state.available(isSearching)
        if (all.isEmpty()) {
            val isKnown = state.content != HomeContent.Loading && state.content != HomeContent.Unavailable
            return flowOf(
                WritableChats(
                    groups = if (isKnown) emptyList() else null,
                    hasFailed = state.content == HomeContent.Unavailable,
                    isBusy = state.content == HomeContent.Loading,
                ),
            )
        }
        val isBusy = all.any { it.id !in ends }
        val hasFailed = all.any { ends[it.id] == false }
        return combine(all.map { home.rooms.open(it.id).state }) { lists ->
            // One that comes later never pushes another one away from under the finger.
            val settled = all.zip(lists).takeWhile { (workspace, list) -> list.open != null || workspace.id in ends }
            val known =
                settled.mapNotNull { (workspace, list) ->
                    val open = list.open ?: return@mapNotNull null
                    val rooms =
                        when {
                            readingFrom == null -> open
                            list.isGone -> emptyList()
                            else -> (open + list.closed).filter { !it.isNew && !it.title.isNullOrBlank() }
                        }
                    workspace to rooms
                }
            WritableChats(
                groups =
                    known
                        .map { (workspace, chats) ->
                            WritableChats.Group(workspace, if (isSearching) chats else chats.take(FEW))
                        }.filter { it.chats.isNotEmpty() }
                        .takeUnless { known.isEmpty() && (isBusy || hasFailed) },
                hasFailed = hasFailed && !isBusy,
                isBusy = isBusy,
            )
        }
    }

    private companion object {
        /** About as many workspaces as a person works in at a time. */
        const val FIRST = 8

        /** Each of them takes a request, once. */
        const val MOST = 60
        const val AT_ONCE = 6

        /** So a workspace with many chats leaves room for the next one. */
        const val FEW = 5
    }
}

/**
 * A shortcut can name any chat, including one from a previous organization. Only open a writable chat in the
 * current organization. Otherwise a share stays in the picker and an icon tap leaves the current screen alone.
 */
public suspend fun AccountHome.homeOf(chat: ChatAddress): OrganizationHome? {
    val (placement, organizationId, workspaceId) = chat.workspace
    if (placement != Placement.Cloud) return null
    return withTimeoutOrNull(PATIENCE) {
        val inside =
            place.first { it != AccountPlace.Opening } as? AccountPlace.Inside
                ?: return@withTimeoutOrNull null
        if (inside.organization.id != organizationId || inside.organization.isViewOnly ||
            !inside.organization.workspaceCapabilities.cloud
        ) {
            return@withTimeoutOrNull null
        }
        val home = inside.home
        val row =
            home.state
                .first { it.content != HomeContent.Loading }
                .rows
                .find { it.id.equals(workspaceId, ignoreCase = true) }
        if (row?.workspace?.isWritable(home) != true) return@withTimeoutOrNull null
        val rooms = home.rooms.open(workspaceId)
        val room = { state: RoomsState -> state.room(chat.chatId) }
        // What an earlier read says is enough.
        val now =
            flow {
                rooms.refresh()
                emit(room(rooms.state.value))
            }
        val found = merge(rooms.state.mapNotNull(room), now).first()
        home.takeIf {
            found?.isClosed == false && !rooms.state.value.isGone && place.value == inside &&
                home.state.value.rows
                    .any { it.id.equals(workspaceId, true) && it.workspace.isWritable(home) }
        }
    }
}

/** A chat with its name. */
public data class NamedChat(
    val address: ChatAddress,
    val name: String,
)

/**
 * The last chats of the workspaces that were opened on this phone, as far as the phone knows them. Null while nothing is
 * known, which isn't the same as none.
 */
@OptIn(ExperimentalCoroutinesApi::class)
public fun OrganizationHome.lastChats(byWorkspace: Boolean = false): Flow<List<NamedChat>?> =
    state
        .map { state ->
            if (state.content == HomeContent.Loading || state.content == HomeContent.Unavailable) return@map null
            val writable = state.rows.map { it.workspace }.filter { it.isWritable(this) }
            state.view.opened
                .mapNotNull { id -> writable.find { it.id.equals(id, ignoreCase = true) } }
                .distinctBy { it.id }
                .take(LAST)
                .map { Recent(it.id, it.displayName, if (byWorkspace) rooms.existing(it.id) else null) }
        }.distinctUntilChanged()
        .flatMapLatest { ids ->
            if (ids.isNullOrEmpty()) return@flatMapLatest flowOf(ids?.let { emptyList() })
            if (byWorkspace) {
                return@flatMapLatest combine(ids.map { latestChat(it) }) { chats ->
                    ids
                        .zip(chats)
                        .mapNotNull { (workspace, chat) ->
                            val address = WorkspaceAddress(Placement.Cloud, organizationId, workspace.id)
                            chat?.let { NamedChat(ChatAddress(address, it), workspace.name) }
                        }.take(3)
                }
            }
            combine(ids.map { rooms.open(it.id).state }) { lists ->
                if (lists.all { it.open == null }) return@combine null
                ids
                    .map { it.id }
                    .zip(lists)
                    .flatMap { (id, list) ->
                        list.open
                            .orEmpty()
                            .filter { !it.isNew }
                            .map { id to it }
                    }.sortedByDescending { (_, room) -> room.at ?: Instant.MIN }
                    .mapNotNull { (id, room) ->
                        val address = ChatAddress(WorkspaceAddress(Placement.Cloud, organizationId, id), room.id)
                        room.title?.let { NamedChat(address, it) }
                    }.take(NAMED)
            }
        }.distinctUntilChanged()

private data class Recent(
    val id: String,
    val name: String,
    val opened: WorkspaceRooms?,
)

private fun OrganizationHome.latestChat(workspace: Recent): Flow<String?> {
    val active = workspace.opened
    if (active != null) {
        return active.state.map { list ->
            if (list.isGone) return@map null
            list.open
                .orEmpty()
                .filterNot { it.isNew || it.isClosed }
                .maxByOrNull { it.at ?: Instant.MIN }
                ?.id
        }
    }
    return flow {
        val saved = rooms.savedList(workspace.id)
        emit(saved?.let(::latestSavedChat))
    }
}

private fun latestSavedChat(value: String): String? {
    val copy =
        try {
            WireJson.decodeFromString<RoomCopy>(value)
        } catch (_: SerializationException) {
            return null
        }
    return copy.chats
        .orEmpty()
        .filterNot { it.archived == true }
        .maxByOrNull { chat ->
            maxOf(chat.updatedAt ?: chat.createdAt ?: Long.MIN_VALUE, copy.lines[chat.id]?.at ?: Long.MIN_VALUE)
        }?.id
}

private fun Workspace.isWritable(home: OrganizationHome) = SessionRights.of(this, home.viewerId).mayWrite

private val PATIENCE = 6.seconds
private const val LAST = 5

/** Android's share window shows about half of them. */
private const val NAMED = 8
