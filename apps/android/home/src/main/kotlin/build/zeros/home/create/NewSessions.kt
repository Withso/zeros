package build.zeros.home.create

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import build.zeros.composer.AgentLook
import build.zeros.composer.Composers
import build.zeros.composer.LocalField
import build.zeros.core.CloudFailure
import build.zeros.core.Organization
import build.zeros.core.composer.OfferedAgents
import build.zeros.core.create.CreateDraft
import build.zeros.core.create.CreateProblem
import build.zeros.core.create.CreateProject
import build.zeros.core.create.CreateProjects
import build.zeros.core.create.CreateRepository
import build.zeros.core.create.CreateState
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.WorkspaceCreates
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.Connection
import build.zeros.core.home.OrganizationHome
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.cancel as cancelScope

/** One editor for each organization of this account, including copies still arriving from a picker. */
public class NewSessions(
    private val account: AccountHome,
    internal val composers: Composers,
    private val saved: SavedCreates,
    internal val scope: CoroutineScope,
    internal val starts: WorkspaceStarts? = null,
    private val confirmed: ConfirmedStart? = null,
    private val onSubmitted: (OrganizationHome, String) -> Unit = { _, _ -> },
    private val submit: suspend (WorkspaceCreates, CreateDraft, Boolean) -> String?,
) {
    private val editors = mutableMapOf<String, SessionEditor>()
    internal var current: SessionEditor? by mutableStateOf(null)
        private set

    init {
        scope.launch {
            combine(account.place, account.organizations) { place, organizations ->
                val admitted = organizations.map { it.id }.toSet()
                for (id in editors.keys - admitted) editors.remove(id)?.leave()
                (place as? AccountPlace.Inside)?.takeIf { it.organization.id in admitted }
            }.distinctUntilChanged().collectLatest { place ->
                current = null
                if (place == null) return@collectLatest
                val id = place.organization.id
                val editor =
                    editors.getOrPut(id) {
                        SessionEditor(
                            account,
                            composers,
                            saved,
                            scope + SupervisorJob(scope.coroutineContext.job),
                            id,
                            confirmed,
                            onSubmitted,
                            submit,
                        )
                    }
                current = editor
                editor.follow(place.home)
            }
        }
    }
}

private data class ProjectTarget(
    val key: String,
    val repositories: List<CreateRepository>,
)

/** Drafts of earlier versions have no numbers, and stay with their project. */
private val CreateProject.target get() = ProjectTarget(key, repositories.map { it.copy(repositoryId = null) })

internal class SessionEditor(
    private val account: AccountHome,
    private val composers: Composers,
    private val saved: SavedCreates,
    private val scope: CoroutineScope,
    val id: String,
    private val confirmed: ConfirmedStart?,
    val onSubmitted: (OrganizationHome, String) -> Unit,
    private val submit: suspend (WorkspaceCreates, CreateDraft, Boolean) -> String?,
) {
    // Keep the name for the warning, never a usable selection or an offline confirmation.
    private var blockedProject by mutableStateOf<CreateProject?>(null)
    val blockedName: String? get() = if (draft.project == null && projects != null) blockedProject?.name else null
    var deniedRepository: String? by mutableStateOf(null)
        private set
    private var offline by mutableStateOf(false)
    private var allowed by mutableStateOf<String?>(null)
    private val lane = Mutex()
    private val membership = scope.coroutineContext.job
    private var dirty = false
    private var saving = false
    private val place get() =
        (account.place.value as? AccountPlace.Inside)?.takeIf {
            membership.isActive && it.organization.id == id && account.organizations.value.any { org -> org.id == id }
        }
    var field by mutableStateOf<LocalField?>(null)
        private set
    var draft by mutableStateOf(CreateDraft(id))
        private set
    var state by mutableStateOf<CreateState?>(null)
        private set
    var storageFailed by mutableStateOf(false)
        private set
    var submitting by mutableStateOf(false)
        private set
    var projects by mutableStateOf<CreateProjects?>(null)
        private set
    var projectsFailed by mutableStateOf(false)
        private set
    private var offered by mutableStateOf(OfferedAgents.State())
    private var visible = scope
    private var loading: Job? = null
    private var firstVisit = false
    var openRequested by mutableStateOf(false)
    var importing by mutableStateOf(false)
    var storedDeliveries by mutableStateOf(emptyList<String>())
        private set

    fun admits(home: OrganizationHome): Boolean {
        val active = place ?: return false
        return active.home === home && !active.organization.isViewOnly &&
            active.organization.workspaceCapabilities.cloud
    }

    fun retrySelection() {
        place?.home?.let { refresh(it) }
    }

    private val checks = mutableStateMapOf<ProjectTarget, Map<String, CreateProblem>>()
    private val checking = mutableSetOf<ProjectTarget>()

    fun access(project: CreateProject): Map<String, CreateProblem> = checks[project.target].orEmpty()

    // A name or copy status change updates the screen without editing the saved selection.
    val displayDraft: CreateDraft
        get() {
            val selected = draft.project ?: return draft
            val fresh = projects?.projects?.find { it.key == selected.key } ?: return draft
            return if (fresh == selected) draft else draft.copy(project = fresh)
        }

    private fun showProjects(list: CreateProjects) {
        projects = list
        if (list.needsComputer) {
            // A null legacy installation supplies no names. Only a previous legacy choice can identify it.
            blockedProject = (draft.project ?: blockedProject)?.takeIf { it.id == null }
            deniedRepository = null
        } else {
            val target = blockedProject?.target ?: return
            val fresh = list.projects.find { it.target == target && deniedRepository != null }
            blockedProject = fresh
            if (fresh == null) {
                deniedRepository = null
            } else if (access(fresh)[fresh.key] == CreateProblem.NoAccess) {
                deniedRepository = fresh.name
            }
        }
    }

    private fun owner(home: OrganizationHome) = home.creates(saved, composers.drafts)

    fun leave() {
        scope.cancelScope()
    }

    suspend fun follow(home: OrganizationHome): Unit =
        coroutineScope {
            visible = this
            val owner = lane.withLock { owner(home) }
            launch {
                owner.storageFailed.collect { if (field == null) storageFailed = it }
            }
            launch { account.connection.collect { offline = it == Connection.Offline } }
            if (confirmed != null) {
                launch {
                    val organization = place?.organization ?: return@launch
                    allowed = confirmed.read(id)
                    snapshotFlow {
                        val selected = draft.project
                        when {
                            organization.isViewOnly || !organization.workspaceCapabilities.cloud -> null
                            state == null -> allowed
                            selected == null -> null
                            checks[selected.target]?.isNotEmpty() == true -> null
                            problem(organization) !in listOf(null, CreateProblem.Building) -> null
                            offered.options == null -> allowed
                            checks[selected.target]?.isEmpty() == true -> draft.confirmation()
                            else -> allowed
                        }
                    }.collect { next ->
                        if (allowed != next) {
                            allowed = next
                            confirmed.save(id, next)
                        }
                    }
                }
            }
            owner.state.collect { next ->
                if (next == null || owner.state.value !== next) return@collect
                if (place?.home !== home || !membership.isActive) return@collect
                state = next
                if (dirty || submitting) return@collect
                val local = field
                if (local != null && local.current != draft.field) {
                    local.flush()
                    return@collect
                }
                storageFailed = false
                draft = next.draft
                if (local == null) {
                    firstVisit = draft == CreateDraft(id)
                    field = composers.localField(draft.field, scope) { edited -> edit(draft.copy(field = edited)) }
                } else {
                    local.restore(draft.field)
                }
            }
        }

    fun edit(next: CreateDraft) {
        if (!membership.isActive || next == draft) return
        if (next.project != null && blockedProject != null) {
            blockedProject = null
            deniedRepository = null
        }
        draft = next
        dirty = true
        save()
    }

    fun save() {
        if (saving || submitting || (!dirty && !storageFailed)) return
        dirty = true
        saving = true
        scope.launch {
            try {
                lane.withLock {
                    while (dirty && !submitting) {
                        val snapshot = draft
                        var ok = false
                        val home = place?.home
                        if (home != null) ok = owner(home).edit { snapshot }
                        // A file can finish copying after its organization was closed.
                        if (home == null || (!ok && place?.home !== home)) {
                            account.deliver(id) { ok = owner(it).edit { snapshot } }
                        }
                        storageFailed = !ok
                        if (!ok) break
                        storedDeliveries = snapshot.deliveries
                        if (snapshot === draft) dirty = false
                    }
                }
            } finally {
                saving = false
            }
        }
    }

    /** Why the server turned down what is chosen here. */
    val refused: CreateProblem?
        get() = state?.takeIf { it.draft.project == draft.project && it.draft.starts == draft.starts }?.problem

    fun problem(organization: Organization): CreateProblem? {
        if (refused == CreateProblem.BranchGone) return CreateProblem.BranchGone
        if (draft.project == null && deniedRepository != null) return CreateProblem.NoAccess
        val list = projects ?: CreateProjects(listOfNotNull(draft.project))
        return list.problem(organization, draft, offered.options, draft.project?.let(::access).orEmpty())
    }

    fun canCreate(organization: Organization): Boolean =
        !submitting && !importing && draft.project != null && draft.field.choice != null &&
            (offered.options != null || (offline && allowed != null && allowed == draft.confirmation())) &&
            !organization.isViewOnly && organization.workspaceCapabilities.cloud &&
            problem(organization).let { it == null || it == CreateProblem.Building }

    fun send(
        withoutSending: Boolean,
        onSubmitted: (String) -> Unit,
    ) {
        val local = field ?: return
        local.flush()
        val from = place ?: return
        if (!canCreate(from.organization) || !local.ready || draft.field.isEmpty) return
        val frozen = draft
        submitting = true
        local.locked = true
        scope.launch {
            var result: String? = null
            try {
                lane.withLock {
                    val owner = owner(from.home)
                    if (!owner.edit { frozen }) {
                        storageFailed = true
                        return@withLock
                    }
                    if (draft !== frozen || local.current != frozen.field) return@withLock
                    dirty = false
                    val exact = owner.state.value?.draft ?: return@withLock
                    val active = place ?: return@withLock
                    if (active.home !== from.home || active.organization.isViewOnly ||
                        !active.organization.workspaceCapabilities.cloud || exact.field != frozen.field ||
                        exact.project != frozen.project || exact.starts != frozen.starts ||
                        exact.mergeInto != frozen.mergeInto
                    ) {
                        return@withLock
                    }
                    val issue = problem(active.organization)
                    if (issue != null && issue != CreateProblem.Building) return@withLock
                    result = submit(owner, exact, withoutSending)
                    val confirmed = owner.state.value ?: return@withLock
                    state = confirmed
                    storageFailed =
                        owner.storageFailed.value || (result == null && this@SessionEditor.confirmed != null)
                    if (result != null && local.current == frozen.field) {
                        if (draft === frozen) {
                            draft = confirmed.draft
                        } else {
                            // A catalog refresh may have removed the project during commit.
                            edit(draft.copy(field = confirmed.draft.field))
                        }
                        local.restore(draft.field)
                    }
                }
            } finally {
                local.locked = false
                submitting = false
                save()
            }
            if (place?.home === from.home) result?.let(onSubmitted)
        }
    }

    val agent: AgentLook
        get() {
            val options = offered.options
            val choice = draft.field.choice?.takeIf { options?.agent(it) != null }
            val shown = if (options?.workspaceId == "") choice?.copy(effort = null, speed = null) else choice
            return AgentLook(offered, shown, showsMode = false, showsEffortValue = false)
        }

    private fun deselect(missing: Boolean) {
        firstVisit = false
        val origin = draft.origin?.let { it.copy(pending = false, missing = missing && it.repository != null) }
        edit(draft.copy(project = null, starts = emptyMap(), mergeInto = null, origin = origin))
    }

    fun refresh(
        home: OrganizationHome,
        replace: Boolean = false,
    ) {
        if (replace) {
            loading?.cancel()
            loading = null
            firstVisit = false
            projects = null
            blockedProject = null
            deniedRepository = null
        }
        if (loading?.isActive == true) return
        projectsFailed = false
        loading =
            visible.launch {
                try {
                    val list = home.createCatalog.projects()
                    if (place?.home !== home) return@launch
                    if (!coroutineContext.job.isActive) return@launch
                    val origin = draft.origin
                    val selected = draft.project ?: blockedProject?.takeIf { origin?.repository != null }
                    showProjects(list)
                    if (origin?.pending == true) {
                        edit(origin.resolve(list, draft))
                    } else if (selected != null) {
                        val fresh = list.projects.find { it.key == selected.key }
                        if (fresh?.target != selected.target) deselect(missing = true)
                    } else if (firstVisit && origin?.missing != true) {
                        list.projects.singleOrNull()?.let { edit(draft.choose(it)) }
                    }
                    firstVisit = false
                    val denied = blockedProject?.takeIf { deniedRepository != null }
                    (draft.project ?: denied)?.let { check(home, it) }
                } catch (failure: CloudFailure) {
                    if (place?.home !== home) return@launch
                    if (failure.status == 409 && failure.code == "cloud_computer_rebuild_required") {
                        showProjects(CreateProjects(emptyList(), needsComputer = true))
                    } else {
                        projectsFailed = true
                    }
                }
            }
    }

    fun loadAgents(home: OrganizationHome) {
        if (offered.isLoading) return
        offered = offered.copy(isLoading = true, hasFailed = false)
        visible.launch {
            try {
                val options = home.createCatalog.agents(home.viewerId, home.createSources())
                if (place?.home !== home) return@launch
                offered = OfferedAgents.State(options.copy(agents = options.offered))
                if (draft.field.choice == null) {
                    options
                        .choice(
                            composers.lastChoice?.copy(permissionMode = options.defaultPermissionMode, speed = null),
                        )?.let {
                            field?.choose(it)
                        }
                }
            } catch (_: CloudFailure) {
                offered = offered.copy(hasFailed = true)
            } finally {
                offered = offered.copy(isLoading = false)
            }
        }
    }

    fun check(
        home: OrganizationHome,
        project: CreateProject,
    ) {
        val target = project.target
        if (!checking.add(target)) return
        visible.launch {
            try {
                val result = home.createCatalog.access(project, refresh = true)
                if (place?.home !== home) return@launch
                val selected = target == draft.project?.target
                if (!selected && projects?.projects.orEmpty().none { it.target == target }) return@launch
                checks[target] = result
                if (selected || target == blockedProject?.target) {
                    val denied = result.entries.firstOrNull { it.value == CreateProblem.NoAccess }?.key
                    val current = projects?.projects?.find { it.target == target } ?: project
                    blockedProject = current.takeIf { denied != null }
                    deniedRepository = if (denied == current.key) current.name else denied?.substringAfter('/')
                    if (selected && denied != null) deselect(missing = false)
                }
            } catch (_: CloudFailure) {
                // An outage says nothing about access.
            } finally {
                checking.remove(target)
            }
        }
    }
}
