package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.Placement
import build.zeros.core.SavedReads
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.job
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
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private class Opened(
        val rooms: WorkspaceRooms,
        val job: Job,
    )

    private val opened = HashMap<String, Opened>()
    private val unread = RoomUnread(account, organizationId, saved, scope, clock)

    /** Always the same one for a workspace. */
    public fun open(workspaceId: String): WorkspaceRooms {
        val id = workspaceId.lowercase()
        return synchronized(opened) { opened.getOrPut(id) { opened(id) } }.rooms
    }

    private fun opened(id: String): Opened {
        val job = SupervisorJob(scope.coroutineContext.job)
        return Opened(rooms(id, scope + job), job)
    }

    private fun rooms(
        id: String,
        scope: CoroutineScope,
    ) = WorkspaceRooms(
        account = account,
        address = WorkspaceAddress(Placement.Cloud, organizationId, id),
        client = client,
        saved = saved,
        viewerId = account.accountId,
        workspace = workspace(id),
        agents = agents(id),
        unread = unread,
        scope = scope,
        clock = clock,
    )

    internal fun heard(notice: LiveNotice): Unit = all().forEach { it.heard(notice) }

    /** What the live connection says now, by workspace and session. */
    internal fun heard(turns: Map<String, Map<String, LiveState>>): Unit = unread.heard(turns)

    /** It was deleted, or this account can't see it any more. */
    internal fun remove(workspaceId: String) {
        val id = workspaceId.lowercase()
        synchronized(opened) { opened.remove(id) }?.job?.cancel()
        unread.remove(id)
    }

    private fun all(): List<WorkspaceRooms> = synchronized(opened) { opened.values.map { it.rooms } }
}
