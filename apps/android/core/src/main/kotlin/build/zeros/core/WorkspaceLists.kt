package build.zeros.core

import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerializationException
import java.time.Clock
import java.time.Instant

/** One of an organization's two lists, active or archived. */
public data class WorkspaceList(
    /** In the server's order. Null while nothing is known, which is never the same as none. */
    val workspaces: List<Workspace>? = null,
    /** When the server gave [workspaces]. */
    val readAt: Instant? = null,
    /** [workspaces] is what an earlier start of the app saved. */
    val isSaved: Boolean = false,
    val isLoading: Boolean = false,
    /** Why the last read brought nothing new. */
    val failure: CloudFailure? = null,
)

public data class WorkspaceListsState(
    val active: WorkspaceList = WorkspaceList(),
    val archived: WorkspaceList = WorkspaceList(),
)

/**
 * The workspaces of one organization, as far as this phone knows them. It keeps one state for whoever shows it, so
 * everything here runs on one thread, the one of [scope].
 */
public class WorkspaceLists(
    private val account: AccountKey,
    private val organizationId: String,
    private val client: CloudClient,
    private val saved: SavedReads,
    private val scope: CoroutineScope,
    private val clock: Clock = Clock.systemUTC(),
) {
    /** [order] is that of the request that brought it, so a slow answer never replaces a newer one. */
    private class Row(
        val order: Int,
        val workspace: Workspace,
    )

    private class Read(
        val ids: Set<String>,
        val at: Instant,
        val isSaved: Boolean,
    )

    private val rows = mutableMapOf<String, Row>()
    private val reads = mutableMapOf<ArchivedFilter, Read>()
    private val loads = mutableMapOf<ArchivedFilter, Job>()
    private val failures = mutableMapOf<ArchivedFilter, CloudFailure>()

    /** Workspaces whose access ended, with the last request before that. Only a later one can bring them back. */
    private val removed = mutableMapOf<String, Int>()
    private var requests = 0
    private val saving = Mutex()

    private val mutableState = MutableStateFlow(WorkspaceListsState())
    public val state: StateFlow<WorkspaceListsState> = mutableState.asStateFlow()

    /** Reads one list to its end. While it is being read, a second call waits for the same answer. */
    public suspend fun load(filter: ArchivedFilter) {
        val load =
            loads.getOrPut(filter) {
                scope.launch(start = CoroutineStart.LAZY) {
                    try {
                        read(filter)
                    } finally {
                        loads -= filter
                        publish()
                    }
                }
            }
        load.start()
        load.join()
    }

    /** The server said that this account can't see the workspace any more. */
    public fun remove(workspaceId: String) {
        val id = workspaceId.lowercase()
        removed[id] = requests
        val address = rows.remove(id)?.workspace?.address
        publish()
        if (address != null) save(listOf(change(address, null)))
    }

    private suspend fun read(filter: ArchivedFilter) {
        publish()
        try {
            val ids = readToEnd(filter)
            reads[filter] = Read(ids, clock.instant(), isSaved = false)
            failures -= filter
            saveCopy(filter)
        } catch (failure: CloudFailure) {
            failures[filter] = failure
            val shown = reads[filter]
            if (shown == null && failure.reason == CloudFailure.Reason.Unreachable) {
                openCopy(filter)
            } else if (shown?.isSaved == true && failure.reason == CloudFailure.Reason.Refused) {
                reads -= filter
                save(listOf(SavedReadChange(owner, filter.savedName, value = null)))
            }
        }
    }

    /**
     * The server's pages are in the order the workspaces were made, so one that is busy now can be on any of them. The
     * list therefore changes once, when its last page is in.
     */
    private suspend fun readToEnd(filter: ArchivedFilter): Set<String> {
        val ids = linkedSetOf<String>()
        var query: WorkspaceListQuery? = WorkspaceListQuery(organizationId, filter, limit = WorkspaceListQuery.MAX_PAGE)
        var pages = 0
        while (query != null && pages < MAX_PAGES) {
            val order = ++requests
            val page = client.workspaces(query)
            for (workspace in query.workspacesIn(page)) {
                val id = workspace.id.lowercase()
                ids += id
                if (order > (removed[id] ?: 0)) {
                    removed -= id
                    if (order >= (rows[id]?.order ?: 0)) rows[id] = Row(order, workspace)
                }
            }
            val asked = query.cursor
            // A page that names its own cursor would be read over and over.
            query = query.next(page)?.takeIf { it.cursor != asked }
            pages++
        }
        return ids
    }

    private suspend fun openCopy(filter: ArchivedFilter) {
        val list = saved.read(account, owner, filter.savedName) ?: return
        val ids = decode<List<String>>(list.value) ?: return
        val copies = saved.readWorkspaces(account, organizationId, ROW)
        for ((address, copy) in copies) {
            val id = address.workspaceId.lowercase()
            val workspace = decode<Workspace>(copy.value)
            if (workspace != null && id !in rows && id !in removed) rows[id] = Row(order = 0, workspace)
        }
        reads[filter] = Read(ids.toSet(), list.savedAt, isSaved = true)
    }

    /** The newest workspaces only: a phone without a connection needs no more than that. */
    private fun saveCopy(filter: ArchivedFilter) {
        val list = workspaces(filter).orEmpty().take(MAX_SAVED)
        val changes =
            list.mapNotNull { workspace ->
                workspace.address?.let { change(it, WireJson.encodeToString(workspace)) }
            }
        val ids = WireJson.encodeToString(list.map { it.id.lowercase() })
        save(changes + SavedReadChange(owner, filter.savedName, ids))
    }

    /** In the order asked for, so an older answer never lands on a newer one. */
    private fun save(changes: List<SavedReadChange>) {
        val at = clock.instant()
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            saving.withLock { saved.save(account, changes, at) }
        }
    }

    private val owner get() = SavedReadOwner.Organization(organizationId)

    private fun change(
        address: WorkspaceAddress,
        value: String?,
    ) = SavedReadChange(SavedReadOwner.Workspace(address), ROW, value)

    private inline fun <reified T> decode(value: String): T? =
        try {
            WireJson.decodeFromString<T>(value)
        } catch (_: SerializationException) {
            null
        }

    private fun publish() {
        mutableState.value = WorkspaceListsState(list(ArchivedFilter.Exclude), list(ArchivedFilter.Only))
    }

    private fun list(filter: ArchivedFilter): WorkspaceList {
        val read = reads[filter]
        return WorkspaceList(
            workspaces = workspaces(filter),
            readAt = read?.at,
            isSaved = read?.isSaved == true,
            isLoading = filter in loads,
            failure = failures[filter],
        )
    }

    /** Both lists share the rows, so a workspace that one read found archived leaves the active list at once. */
    private fun workspaces(filter: ArchivedFilter): List<Workspace>? =
        reads[filter]?.ids?.mapNotNull { rows[it]?.workspace }?.filter {
            (it.archivedAt != null) == (filter == ArchivedFilter.Only)
        }

    private companion object {
        const val ROW = "row"
        const val MAX_PAGES = 50
        const val MAX_SAVED = 200

        val ArchivedFilter.savedName: String get() = "list.$wireName"
    }
}
