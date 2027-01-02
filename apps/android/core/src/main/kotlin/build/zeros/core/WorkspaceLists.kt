package build.zeros.core

import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import java.time.Clock
import java.time.Instant
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** One of an organization's two lists, active or archived. */
public data class WorkspaceList(
    /** In the server's order. Null while nothing is known, which is never the same as none. */
    val workspaces: List<Workspace>? = null,
    /**
     * What an earlier start of the app saved, while the first read of this one is under way. It is only for showing: a
     * workspace can be archived or lost by now.
     */
    val earlier: List<Workspace>? = null,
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
    /** Archived ones that no list shows, because nobody asked for those: one was archived just now, for example. */
    val others: List<Workspace> = emptyList(),
) {
    internal fun find(id: String): Workspace? =
        (active.workspaces.orEmpty() + archived.workspaces.orEmpty() + others)
            .firstOrNull { it.id.equals(id, ignoreCase = true) }

    internal fun earlier(id: String): Workspace? =
        (active.earlier.orEmpty() + archived.earlier.orEmpty()).firstOrNull { it.id.equals(id, ignoreCase = true) }
}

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

    /** A list as it was saved. A workspace read alone after the request [before] belongs to it as well. */
    private class Copy(
        val ids: Set<String>,
        /** Every workspace the phone saved, which can be many more than [ids]. */
        val rows: Map<String, Lazy<Workspace?>>,
        val at: Instant,
        val before: Int,
    )

    private val rows = mutableMapOf<String, Row>()
    private val reads = mutableMapOf<ArchivedFilter, Read>()
    private val copies = mutableMapOf<ArchivedFilter, Copy>()
    private val asked = linkedSetOf(ArchivedFilter.Exclude)
    private val loads = mutableMapOf<ArchivedFilter, Job>()
    private val failures = mutableMapOf<ArchivedFilter, CloudFailure>()

    /** Workspaces whose access ended, with the last request before that. Only a later one can bring them back. */
    private val removed = mutableMapOf<String, Int>()
    private var requests = 0

    /** Workspaces to read again, one after the other, by [reading]. */
    private val changed = linkedSetOf<String>()
    private var reading: Job? = null
    private val saves = OrderedSaves(account, saved, scope, clock)

    private val mutableState = MutableStateFlow(WorkspaceListsState())
    public val state: StateFlow<WorkspaceListsState> = mutableState.asStateFlow()

    /** Reads one list to its end. While it is being read, a second call waits for the same answer. */
    public suspend fun load(filter: ArchivedFilter) {
        asked += filter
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

    /** Reads the active list, and the archived one if it was ever asked for, from after this call on. */
    public suspend fun refresh() {
        for (filter in asked.toList()) {
            loads[filter]?.join()
            load(filter)
        }
    }

    /**
     * The server said that the workspace changed, or that it is new. Several changes that arrive while one is read take
     * one more read, and many at once are read as lists.
     */
    public fun changed(workspaceId: String) {
        changed += workspaceId.lowercase()
        if (reading?.isActive == true) return
        reading = scope.launch { readChanged() }
    }

    /** The server says each change once, so one that couldn't be read is read later. */
    private suspend fun readChanged() {
        var wait = FIRST_WAIT
        while (changed.isNotEmpty()) {
            val ids = changed.toList()
            val isRead =
                if (ids.size > MAX_SINGLE) {
                    changed.clear()
                    refresh()
                    asked.none { failures[it]?.reason == CloudFailure.Reason.Unreachable }
                } else {
                    changed -= ids.first()
                    readOne(ids.first())
                }
            if (isRead) {
                wait = FIRST_WAIT
            } else {
                changed += ids
                delay(wait)
                wait = minOf(wait * 2, LONGEST_WAIT)
            }
        }
    }

    /** False when the server couldn't say now. */
    private suspend fun readOne(id: String): Boolean {
        val order = ++requests
        val workspace =
            try {
                client.workspace(organizationId, id)
            } catch (failure: CloudFailure) {
                if (failure.isGone && order > (rows[id]?.order ?: 0)) remove(id, order)
                return failure.reason != CloudFailure.Reason.Unreachable
            }
        if (order <= (removed[id] ?: 0) || order < (rows[id]?.order ?: 0)) return true
        removed -= id
        rows[id] = Row(order, workspace)
        for ((filter, read) in reads.toMap()) {
            if (id !in read.ids) reads[filter] = Read(setOf(id) + read.ids, read.at, read.isSaved)
        }
        publish()
        workspace.address?.let { saves.save(listOf(change(it, WireJson.encodeToString(workspace)))) }
        reads.keys.forEach { saveIds(it) }
        return true
    }

    /** The second is a workspace without an owner, which the lists leave out as well. */
    private val CloudFailure.isGone: Boolean get() = status == 404 || code == "team_ownership_required"

    /** The server said that this account can't see the workspace any more. */
    public fun remove(workspaceId: String): Unit = remove(workspaceId.lowercase(), requests)

    private fun remove(
        id: String,
        order: Int,
    ) {
        removed[id] = maxOf(order, removed[id] ?: 0)
        val address = rows.remove(id)?.workspace?.address
        publish()
        if (address != null) saves.save(listOf(change(address, null)))
    }

    private suspend fun read(filter: ArchivedFilter): Unit =
        coroutineScope {
            publish()
            val before = requests
            val copying = if (filter in reads) null else launch { readCopy(filter, before) }
            try {
                val ids = readToEnd(filter)
                reads[filter] = Read(withNewer(ids, before), clock.instant(), isSaved = false)
                failures -= filter
                saveCopy(filter)
            } catch (failure: CloudFailure) {
                failures[filter] = failure
                when (failure.reason) {
                    CloudFailure.Reason.Unreachable, CloudFailure.Reason.Unreadable -> {
                        copying?.join()
                        copies[filter]?.let { open(it, filter) }
                    }

                    CloudFailure.Reason.Refused -> {
                        if (reads[filter]?.isSaved != false) {
                            reads -= filter
                            saves.save(listOf(SavedReadChange(owner, filter.savedName, value = null)))
                        }
                    }

                    CloudFailure.Reason.SignIn -> {}
                }
            } finally {
                copying?.cancel()
                copies -= filter
            }
        }

    /** A workspace read alone after the request [before] can be missing in [ids], because its page came earlier. */
    private fun withNewer(
        ids: Set<String>,
        before: Int,
    ): Set<String> = rows.filterValues { it.order > before }.keys - ids + ids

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

    private suspend fun readCopy(
        filter: ArchivedFilter,
        before: Int,
    ) {
        val list = saved.read(account, owner, filter.savedName) ?: return
        val ids = decode<List<String>>(list.value) ?: return
        val copies = saved.readWorkspaces(account, organizationId, ROW)
        val rows =
            copies.entries.associate { (address, copy) ->
                address.workspaceId.lowercase() to lazy { decode<Workspace>(copy.value) }
            }
        this.copies[filter] = Copy(ids.toSet(), rows, list.savedAt, before)
        publish()
    }

    /** No answer came, so the copy is what this phone knows. */
    private fun open(
        copy: Copy,
        filter: ArchivedFilter,
    ) {
        for ((id, row) in copy.rows) {
            if (id !in rows && id !in removed) row.value?.let { rows[id] = Row(order = 0, it) }
        }
        reads[filter] = Read(withNewer(copy.ids, copy.before), copy.at, isSaved = true)
    }

    private fun saveCopy(filter: ArchivedFilter) {
        val rows =
            newest(filter).mapNotNull { workspace ->
                workspace.address?.let { change(it, WireJson.encodeToString(workspace)) }
            }
        saves.save(rows)
        saveIds(filter)
    }

    /** With the time of the whole list: one workspace read alone doesn't make the others newer. */
    private fun saveIds(filter: ArchivedFilter) {
        val ids = WireJson.encodeToString(newest(filter).map { it.id.lowercase() })
        saves.save(listOf(SavedReadChange(owner, filter.savedName, ids)), reads.getValue(filter).at)
    }

    /** A phone without a connection needs no more than these. */
    private fun newest(filter: ArchivedFilter): List<Workspace> = workspaces(filter).orEmpty().take(MAX_SAVED)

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
        val active = list(ArchivedFilter.Exclude)
        val archived = list(ArchivedFilter.Only)
        val listed = (active.workspaces.orEmpty() + archived.workspaces.orEmpty()).mapTo(mutableSetOf()) { it.id }
        // Another one that no list has any more is old: it may be gone.
        val others = rows.values.map { it.workspace }.filter { it.archivedAt != null && it.id !in listed }
        mutableState.value = WorkspaceListsState(active, archived, others)
    }

    private fun list(filter: ArchivedFilter): WorkspaceList {
        val read = reads[filter]
        return WorkspaceList(
            workspaces = workspaces(filter),
            earlier = copies[filter]?.let { earlier(it, filter) },
            readAt = read?.at,
            isSaved = read?.isSaved == true,
            isLoading = filter in loads,
            failure = failures[filter],
        )
    }

    /** Both lists share the rows, so a workspace that one read found archived leaves the active list at once. */
    private fun workspaces(filter: ArchivedFilter): List<Workspace>? =
        reads[filter]?.ids?.mapNotNull { rows[it]?.workspace }?.filter { it.isIn(filter) }

    private fun earlier(
        copy: Copy,
        filter: ArchivedFilter,
    ): List<Workspace> =
        withNewer(copy.ids, copy.before)
            .mapNotNull { id -> rows[id]?.workspace ?: copy.rows[id]?.value.takeIf { id !in removed } }
            .filter { it.isIn(filter) }

    private fun Workspace.isIn(filter: ArchivedFilter) = (archivedAt != null) == (filter == ArchivedFilter.Only)

    private companion object {
        const val ROW = "row"
        const val MAX_PAGES = 50
        const val MAX_SAVED = 200
        const val MAX_SINGLE = 5
        val FIRST_WAIT: Duration = 2.seconds
        val LONGEST_WAIT: Duration = 60.seconds

        val ArchivedFilter.savedName: String get() = "list.$wireName"
    }
}
