package build.zeros.core.home

import build.zeros.core.Workspace
import java.time.Instant
import java.time.ZoneId

/** One workspace with everything that its row, the groups and the filters say about it. */
public data class HomeRow(
    val workspace: Workspace,
    val status: AgentStatus,
    val state: RowState,
    /** Null for a workspace of someone else that this account doesn't follow. Only Search shows those. */
    val owner: WorkspaceOwner?,
    val pullRequests: List<PullRequestMark>,
    /** An agent finished here and nobody looked yet on this phone. */
    val isUnread: Boolean,
    /** A message was started here on this phone and not sent. */
    val hasDraft: Boolean,
    val updatedAt: Instant?,
    val createdAt: Instant?,
) {
    public val id: String get() = workspace.id
    public val name: String get() = workspace.displayName
    public val isArchived: Boolean get() = workspace.archivedAt != null
}

public enum class HomeContent {
    Loading,
    Rows,

    /** Neither active nor archived workspaces. */
    Empty,

    /** Archived workspaces, which the View menu can show, and no others. */
    OnlyArchived,

    /** Nothing to show, because it couldn't be read. */
    Unavailable,
}

/** What this phone knows of one organization's workspaces. */
public data class HomeState(
    val organizationId: String,
    val content: HomeContent = HomeContent.Loading,
    /** With the latest first, the ones that only Search shows included. */
    val rows: List<HomeRow> = emptyList(),
    /** The choices of the View menu, as far as they mean something here. */
    val view: HomeView = HomeView(),
    /** People share their workspaces here, so there is an owner to choose by. */
    val sharesTeam: Boolean = false,
    /** The last read failed: the rows are from an earlier one. */
    val isMissed: Boolean = false,
    /**
     * With what an earlier start of the app saved in place of what this one is still reading. It is only for showing:
     * nothing may be sent or shared by it, and what it lacks can be there all the same.
     */
    val earlier: HomeState? = null,
) {
    /** What Home and Search show. */
    public val shown: HomeState get() = earlier ?: this

    private val listed: List<HomeRow> get() = rows.filter { it.owner != null }

    /** [names] puts names in order as people expect it in their language. */
    public fun groups(
        now: Instant,
        zone: ZoneId,
        names: Comparator<String>,
    ): List<HomeGroup> = grouped(now, zone).shown(organizationId, names)

    /** The groups to put in order or to hide. */
    public fun arrangement(
        now: Instant,
        zone: ZoneId,
    ): List<ArrangedGroup> = grouped(now, zone).arrangement()

    private fun grouped(
        now: Instant,
        zone: ZoneId,
    ) = HomeGroups(listed, view, now.atZone(zone).toLocalDate(), zone)

    /** For the filter: the ones of Home, and any still chosen whose last workspace left, so it can be taken off again. */
    public val filterRepositories: List<String>
        get() = (repositories(listed) + view.repositories[organizationId].orEmpty()).distinctBy { it.lowercase() }

    /** Those Search can look through, the one worked in last first. */
    public val repositories: List<String> get() = repositories(rows)

    private fun repositories(rows: List<HomeRow>) = rows.map { it.workspace.repository }.distinctBy { it.lowercase() }

    /** What was opened last on this phone, or where nothing was, what was worked in last. */
    public fun recent(repository: String?): List<HomeRow> {
        val rows = rowsIn(repository)
        val byId = rows.associateBy { it.id.lowercase() }
        return view.opened
            .mapNotNull(byId::get)
            .ifEmpty { rows }
            .take(MAX_RECENT)
    }

    public fun search(
        words: String,
        repository: String?,
    ): List<HomeRow> {
        val folded = words.trim().folded()
        return rowsIn(repository).filter { row ->
            val workspace = row.workspace
            listOf(row.name, workspace.name, workspace.repository, workspace.branch).any { folded in it.folded() }
        }
    }

    private fun rowsIn(repository: String?) =
        rows.filter { repository == null || it.workspace.repository.equals(repository, ignoreCase = true) }

    private companion object {
        const val MAX_RECENT = 5
    }
}
