package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.OrderedSaves
import build.zeros.core.Placement
import build.zeros.core.SavedReadChange
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import java.time.Clock

/** The sessions of every workspace of one organization that was opened. */
public class Rooms internal constructor(
    private val account: AccountKey,
    private val organizationId: String,
    private val client: CloudClient,
    private val saved: SavedReads,
    private val workspace: (id: String) -> Flow<Workspace?>,
    /** What the agents of one workspace are at, by session. */
    private val agents: (workspaceId: String) -> Flow<Map<String, LiveState>>,
    private val waiting: WaitingMessages,
    private val edits: AccountEdits,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private val opened = HashMap<String, WorkspaceRooms>()
    private val changes = MutableStateFlow(0L)
    private val unread = RoomUnread(account, organizationId, saved, scope, clock)
    private val saves = OrderedSaves(account, saved, scope, clock)

    /** Null before the first list. */
    private var active: Set<String>? = null

    /** A shortcut may consult the current list or the saved one without starting a workspace reader. */
    internal fun existing(id: String): Flow<WorkspaceRooms?> =
        changes.map { synchronized(opened) { opened[id.lowercase()] } }.distinctUntilChanged()

    internal suspend fun savedList(id: String): String? =
        saved.read(account, SavedReadOwner.Workspace(address(id.lowercase())), RoomCopy.NAME)?.value

    /** Always the same one for a workspace. */
    public fun open(workspaceId: String): WorkspaceRooms {
        val id = workspaceId.lowercase()
        return synchronized(opened) {
            opened[id] ?: rooms(id).also {
                opened[id] = it
                changes.value++
            }
        }
    }

    private fun rooms(id: String) =
        WorkspaceRooms(
            account = account,
            address = address(id),
            client = client,
            saved = saved,
            viewerId = account.accountId,
            workspace = workspace(id),
            agents = agents(id),
            unread = unread,
            waiting = waiting,
            edits = edits.open(address(id)),
            scope = scope + SupervisorJob(scope.coroutineContext.job),
            clock = clock,
        )

    private fun address(id: String) = WorkspaceAddress(Placement.Cloud, organizationId, id)

    internal fun heard(notice: LiveNotice): Unit = all().forEach { it.heard(notice) }

    /** What the live connection says now, by workspace and session. */
    internal fun heard(turns: Map<String, Map<String, LiveState>>): Unit = unread.heard(turns)

    /** It was deleted, or this account can't see it any more. */
    internal fun remove(workspaceId: String) {
        val id = workspaceId.lowercase()
        synchronized(opened) {
            opened.remove(id)?.also { changes.value++ }
        }?.end()
        unread.remove(id)
        erase(setOf(id))
    }

    /** The workspaces that are active now. Another one is archived, or the access to it ended, so its copy goes. */
    internal fun keepOnly(workspaceIds: Set<String>) {
        scope.launch {
            val before = active
            active = workspaceIds
            // What an earlier start of the app left is known only from the copies themselves.
            val kept =
                before ?: saved.readWorkspaces(account, organizationId, RoomCopy.NAME).keys.map { it.workspaceId }
            val shown = synchronized(opened) { opened.keys.toSet() }
            erase(kept.map { it.lowercase() } - workspaceIds - shown)
        }
    }

    private fun erase(ids: Collection<String>) {
        if (ids.isEmpty()) return
        saves.save(
            ids.flatMap { id ->
                listOf(RoomCopy.NAME, SetupRepairs.GIVEN, SetupRepairs.OTHERS).map {
                    SavedReadChange(SavedReadOwner.Workspace(address(id)), it, value = null)
                }
            },
        )
    }

    internal fun forgetTools(): Unit = all().forEach { it.tools.forget() }

    private fun all(): List<WorkspaceRooms> = synchronized(opened) { opened.values.toList() }
}
