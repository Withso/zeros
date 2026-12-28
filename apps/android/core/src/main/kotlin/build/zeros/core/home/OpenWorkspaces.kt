package build.zeros.core.home

import build.zeros.core.CloudClient
import build.zeros.core.SavedReads
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAccess
import build.zeros.core.auth.AccountKey
import build.zeros.core.changes.WorkspaceChanges
import build.zeros.core.changes.WorkspaceComputer
import build.zeros.core.changes.WorkspaceSleep
import build.zeros.core.changes.computer
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.live.LiveState
import build.zeros.core.pulls.LocalBranch
import build.zeros.core.pulls.MergeHistory
import build.zeros.core.pulls.MergeRecord
import build.zeros.core.pulls.PullRequestPage
import build.zeros.core.pulls.PullRequestPlace
import build.zeros.core.pulls.RepositoryInstructions
import build.zeros.core.pulls.askedRepository
import build.zeros.core.pulls.pullRequestPlace
import build.zeros.core.rooms.DetailsChanges
import build.zeros.core.rooms.RoomSearch
import build.zeros.core.rooms.Setup
import build.zeros.core.rooms.SetupRepairs
import build.zeros.core.rooms.WorkspaceRooms
import build.zeros.core.rooms.setupRepositories
import build.zeros.core.send.isBusy
import build.zeros.core.transcripts.TranscriptRequest
import build.zeros.core.transcripts.Transcripts
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.supervisorScope
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import java.time.Clock
import kotlin.coroutines.CoroutineContext

/** An agent works in one of the sessions, or waits for the person in the middle of its work. */
public val Map<String, LiveState>.hasOpenTurn: Boolean get() = values.any { it.isBusy }

/** Everything around the sessions of one workspace: its computer, its pull request, its setup and its details. */
public class OpenWorkspace internal constructor(
    public val sleep: WorkspaceSleep,
    public val changes: WorkspaceChanges,
    /** Finds a session by its name or by what was said in it. */
    public val search: RoomSearch,
    public val setups: StateFlow<List<Setup>>,
    /** Archives it and brings it back. */
    public val details: DetailsChanges,
    /** Reads a session to copy or share it. */
    public val transcript: TranscriptRequest,
    /** What the person's settings of the repository add to the jobs for an agent. */
    public val instructions: RepositoryInstructions,
    private val page: PullPages,
    private val history: MergeHistory,
    private val scope: CoroutineScope,
) {
    /**
     * The page of its pull request. It stays the same one until that is another pull request, or the person may do more or
     * less. Null for a workspace that can't be opened.
     */
    public val pullRequest: StateFlow<PullRequestPage?> get() = page.state

    public suspend fun refreshMerges(repository: String): Unit = history.read(repository)

    public val merges: StateFlow<List<MergeRecord>> get() = history.state

    /** All checkouts share the same page per repository. Only the visible page polls GitHub. */
    public val pullRequests: StateFlow<Map<String, PullRequestPage>> get() = page.pages

    /** For [work] that goes on when the screen goes on which it was asked for. */
    public fun carryOut(work: suspend () -> Unit) {
        scope.launch { work() }
    }
}

/** The page of a workspace's pull request, and when it becomes another one. */
internal class PullPages(
    workspace: StateFlow<Workspace>,
    private val viewerId: String,
    private val page: (PullRequestPlace, isViewOnly: Boolean) -> PullRequestPage,
    scope: CoroutineScope,
) {
    private class Entry(
        val place: PullRequestPlace,
        val viewOnly: Boolean,
        val page: PullRequestPage,
    ) {
        fun still(
            next: PullRequestPlace,
            readOnly: Boolean,
        ): Boolean {
            if (viewOnly != readOnly || next.isOneOfSeveral != place.isOneOfSeveral) return false
            val known = next.known
            val before = place.known
            if (known?.number == before?.number && known?.branch == before?.branch &&
                known?.baseBranch == before?.baseBranch
            ) {
                return true
            }
            // GitHub can tell this very page about a new target before the workspace repeats it.
            val found = page.state.value.pull ?: return false
            return known != null && known.number == found.number &&
                (known.branch == null || known.branch == found.branch) &&
                (known.baseBranch == null || known.baseBranch == found.base)
        }
    }

    private var current = emptyMap<String, Entry>()

    private fun pages(workspace: Workspace): Map<String, PullRequestPage> {
        val readOnly = (workspace.access(viewerId) as? WorkspaceAccess.Available)?.canExecute != true
        val names =
            workspace.repositories
                .orEmpty()
                .map { it.repository }
                .ifEmpty { listOf(workspace.repository) }
        current =
            buildMap {
                for (name in names) {
                    val place = workspace.pullRequestPlace(name) ?: continue
                    val key = name.lowercase()
                    val before = current[key]?.takeIf { it.still(place, readOnly) }
                    put(key, Entry(place, readOnly, before?.page ?: page(place, readOnly)))
                }
            }
        return current.mapValues { it.value.page }
    }

    private val initial = pages(workspace.value)
    private val main = MutableStateFlow(initial.values.firstOrNull())
    val state: StateFlow<PullRequestPage?> = main
    val pages: StateFlow<Map<String, PullRequestPage>> =
        workspace
            .map { next ->
                pages(next).also { main.value = it.values.firstOrNull() }
            }.stateIn(scope, SharingStarted.Eagerly, initial)
}

/** What is around the sessions of every workspace of one organization that was opened. */
public class OpenWorkspaces internal constructor(
    private val account: AccountKey,
    private val organizationId: String,
    private val client: CloudClient,
    private val saved: SavedReads,
    private val link: (workspaceId: String) -> WorkspaceLink,
    private val workspace: (id: String) -> Flow<Workspace?>,
    private val rooms: (workspaceId: String) -> WorkspaceRooms,
    /** What the agents of one workspace are at, by session. */
    private val agents: (workspaceId: String) -> Flow<Map<String, LiveState>>,
    /** Hears how a workspace is after it was changed here. */
    private val onChange: (Workspace) -> Unit,
    private val scope: CoroutineScope,
    private val clock: Clock,
    private val parsing: CoroutineContext = Dispatchers.Default,
    private val delivered: suspend (String, String, String) -> Boolean,
) {
    private class Opened(
        val workspace: OpenWorkspace,
        val job: Job,
    )

    private val opened = HashMap<String, Opened>()
    private val transcripts = Transcripts(client, clock)

    /**
     * Always the same one for a workspace, which is as it was [known] last until there are news of it. Null for one that
     * this version of the app can't open.
     */
    public fun open(known: Workspace): OpenWorkspace? {
        if (known.address == null) return null
        return synchronized(opened) {
            opened.getOrPut(known.id.lowercase()) {
                val job = SupervisorJob(scope.coroutineContext.job)
                Opened(opened(known, scope + job), job)
            }
        }.workspace
    }

    private fun opened(
        known: Workspace,
        scope: CoroutineScope,
    ): OpenWorkspace {
        // With the last news, because the list can leave it out for a moment.
        val workspace = workspace(known.id).filterNotNull().stateIn(scope, SharingStarted.Eagerly, known)
        val isWorking =
            agents(known.id)
                .map { it.hasOpenTurn }
                .stateIn(scope, SharingStarted.Eagerly, initialValue = false)
        val address = checkNotNull(known.address)
        val link = link(known.id)
        val sleep = WorkspaceSleep(workspace, account.accountId, link.state, client, scope)
        val instructions = RepositoryInstructions(organizationId, known.repository, client)
        val changes =
            WorkspaceChanges(
                workspace = workspace,
                sleep = sleep,
                client = client,
                computer = link.computer { null },
                isWorking = isWorking,
                instructions = { name ->
                    val settings =
                        if (name ==
                            known.repository
                        ) {
                            instructions
                        } else {
                            RepositoryInstructions(organizationId, name, client)
                        }
                    settings.createPullRequest()
                },
                scope = scope,
                parsing = parsing,
            )
        scope.launch { link.frames.collect { frame -> heard(frame, changes) } }
        val repairs =
            SetupRepairs(account, address, known.repository, saved, scope, clock) { chat, message ->
                delivered(known.id, chat, message)
            }
        val setups = MutableStateFlow<List<Setup>>(emptyList())
        scope.launch {
            workspace.map { it.setupRepositories }.distinctUntilChanged().collectLatest { names ->
                supervisorScope {
                    setups.value =
                        names.map { name ->
                            Setup(
                                account,
                                address,
                                workspace,
                                link.computer { name },
                                repairs,
                                this,
                                name,
                                refresh = { onChange(workspace.value) },
                            )
                        }
                }
            }
        }
        val history = MergeHistory(address, client, account, saved, scope, clock, changes::merged)
        return OpenWorkspace(
            history = history,
            sleep = sleep,
            changes = changes,
            search = RoomSearch(client, address, rooms(known.id).state, scope),
            setups = setups,
            details = DetailsChanges(client, scope, onChange),
            transcript = TranscriptRequest(transcripts, scope),
            instructions = instructions,
            page =
                PullPages(
                    workspace,
                    account.accountId,
                    { place, isViewOnly ->
                        val local =
                            LocalBranch(known.id, link.computer { place.askedRepository }, sleep.state, link.news)
                        PullRequestPage(place, isViewOnly, account, client, saved, scope, clock, local, history)
                    },
                    scope,
                ),
            scope = scope,
        )
    }

    private fun heard(
        frame: LinkFrame,
        changes: WorkspaceChanges,
    ) {
        when {
            frame.connects -> changes.connected()
            frame.changesFiles -> changes.changed()
        }
    }

    /** Whenever the files or commits of a workspace can be other ones than before. */
    private val WorkspaceLink.news: Flow<Unit>
        get() = frames.filter { it.connects || it.changesFiles }.map {}

    /** It was deleted, or this account can't see it any more. */
    internal fun remove(workspaceId: String) {
        synchronized(opened) { opened.remove(workspaceId.lowercase()) }?.job?.cancel()
    }

    private val LinkFrame.connects: Boolean get() = type == "ENGINE_READY"

    /** Files of the workspace, or what Git knows of them. */
    private val LinkFrame.changesFiles: Boolean
        get() = type == "DB_CHANGED" && (fields["kinds"] as? JsonArray).orEmpty().contains(JsonPrimitive("workspaces"))
}
