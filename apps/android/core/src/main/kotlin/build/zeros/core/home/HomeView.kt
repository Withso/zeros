package build.zeros.core.home

import build.zeros.core.WireJson
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json

@Serializable
public enum class HomeSort {
    @SerialName("updated")
    Updated,

    @SerialName("created")
    Created,

    @SerialName("name")
    Name,
}

/** In the order of the menu. */
@Serializable
public enum class HomeGrouping {
    @SerialName("repository")
    Repository,

    @SerialName("status")
    Status,

    @SerialName("owner")
    Owner,

    @SerialName("lastUpdated")
    Recency,

    @SerialName("pullRequest")
    PullRequest,

    @SerialName("none")
    None,
}

/** Whose work a workspace is: this account's own, or someone else's that it follows. */
@Serializable
public enum class WorkspaceOwner {
    @SerialName("mine")
    Mine,

    @SerialName("following")
    Following,
}

/** The menus that have a Reset of their own. */
public enum class HomeMenu { All, Sort, Filter, Statuses, Repositories, PullRequests, Owners, Group, SubGroup, Show }

/** The choices of the View menu, with the folded sections and the workspaces opened last. An account has one of these. */
@Serializable
public data class HomeView(
    val sort: HomeSort = HomeSort.Updated,
    /** The oldest first, or Z to A. */
    val isReversed: Boolean = false,
    /** The Mac starts with this off, the phones with it on. */
    val needsYouOnTop: Boolean = true,
    /** A row shows when it fits every filter in use. The values of one filter are alternatives. */
    val statuses: Set<AgentStatus> = emptySet(),
    /** Null stands for a workspace without a pull request. */
    val pullRequests: Set<PullRequestState?> = emptySet(),
    val owners: Set<WorkspaceOwner> = emptySet(),
    /** For each organization, by its ID. */
    val repositories: Map<String, List<String>> = emptyMap(),
    val unreadOnly: Boolean = false,
    val draftOnly: Boolean = false,
    val grouping: HomeGrouping = HomeGrouping.Repository,
    val subGrouping: HomeGrouping = HomeGrouping.None,
    val hidesEmptyGroups: Boolean = false,
    val showsProjectName: Boolean = false,
    val isCompact: Boolean = false,
    val showsArchived: Boolean = false,
    /** These three hold a [GroupKey.id] for each group, of every grouping and organization. */
    private val arranged: List<String> = emptyList(),
    private val hidden: List<String> = emptyList(),
    private val folded: List<String> = emptyList(),
    /** By lowercase ID, the latest first. */
    val opened: List<String> = emptyList(),
) {
    /** Archived is one of the statuses. Under any other grouping the menu's own switch decides. */
    public val includesArchived: Boolean
        get() = if (grouping == HomeGrouping.Status) !hides(GroupKey.Archived) else showsArchived

    public fun groupedBy(grouping: HomeGrouping): HomeView =
        copy(grouping = grouping, subGrouping = subGrouping.takeIf { it != grouping } ?: HomeGrouping.None)

    /** Puts the choices of [menu] back to where they start, those about repositories only in this organization. */
    public fun reset(
        menu: HomeMenu,
        organizationId: String,
    ): HomeView {
        val start = HomeView()
        return when (menu) {
            HomeMenu.Sort -> {
                copy(sort = start.sort, isReversed = start.isReversed, needsYouOnTop = start.needsYouOnTop)
            }

            HomeMenu.Statuses -> {
                copy(statuses = start.statuses)
            }

            HomeMenu.Repositories -> {
                copy(repositories = repositories - organizationId)
            }

            HomeMenu.PullRequests -> {
                copy(pullRequests = start.pullRequests)
            }

            HomeMenu.Owners -> {
                copy(owners = start.owners)
            }

            HomeMenu.Filter -> {
                copy(
                    statuses = start.statuses,
                    pullRequests = start.pullRequests,
                    owners = start.owners,
                    repositories = repositories - organizationId,
                    unreadOnly = start.unreadOnly,
                    draftOnly = start.draftOnly,
                )
            }

            HomeMenu.SubGroup -> {
                copy(subGrouping = start.subGrouping)
            }

            HomeMenu.Group -> {
                copy(
                    grouping = start.grouping,
                    subGrouping = start.subGrouping,
                    hidesEmptyGroups = start.hidesEmptyGroups,
                    arranged = start.arranged,
                    hidden = start.hidden,
                )
            }

            HomeMenu.Show -> {
                copy(showsProjectName = start.showsProjectName)
            }

            HomeMenu.All -> {
                listOf(HomeMenu.Sort, HomeMenu.Filter, HomeMenu.Group, HomeMenu.Show)
                    .fold(this) { view, part -> view.reset(part, organizationId) }
                    .copy(isCompact = start.isCompact, showsArchived = start.showsArchived)
            }
        }
    }

    public fun isChanged(
        menu: HomeMenu,
        organizationId: String,
    ): Boolean = reset(menu, organizationId) != this

    public fun chooses(
        repository: String,
        organizationId: String,
    ): Boolean = repositories[organizationId].orEmpty().any { it.equals(repository, ignoreCase = true) }

    public fun choose(
        repository: String,
        isChosen: Boolean,
        organizationId: String,
    ): HomeView {
        val others = repositories[organizationId].orEmpty().filterNot { it.equals(repository, ignoreCase = true) }
        val next = if (isChosen) others + repository else others
        return copy(
            repositories =
                if (next.isEmpty()) {
                    repositories - organizationId
                } else {
                    repositories +
                        (organizationId to next)
                },
        )
    }

    /** Whether it fits every filter but the one on its repository. One of its pull requests is enough. */
    internal fun fits(row: HomeRow): Boolean {
        val states = row.pullRequests.map { it.state }.ifEmpty { listOf(null) }
        return (statuses.isEmpty() || row.status in statuses) &&
            (pullRequests.isEmpty() || states.any { it in pullRequests }) &&
            (owners.isEmpty() || row.owner in owners) &&
            (!unreadOnly || row.isUnread) &&
            (!draftOnly || row.hasDraft)
    }

    /** The same choices for an organization where nobody shares, so there is no owner to choose by. */
    internal val withoutOwners: HomeView
        get() =
            copy(
                owners = emptySet(),
                grouping = grouping.takeIf { it != HomeGrouping.Owner } ?: HomeGrouping.Repository,
                subGrouping = subGrouping.takeIf { it != HomeGrouping.Owner } ?: HomeGrouping.None,
            ).let { it.groupedBy(it.grouping) }

    public fun hides(group: GroupKey): Boolean =
        group.id in hidden && (group != GroupKey.Archived || grouping == HomeGrouping.Status)

    // Each of these sets what it changes and never turns it around: the change may be made on a saved copy that says
    // the opposite of what was on screen.

    public fun hide(
        group: GroupKey,
        isHidden: Boolean,
    ): HomeView = copy(hidden = hidden.with(group, isHidden))

    public fun unhide(groups: Collection<GroupKey>): HomeView = copy(hidden = hidden - groups.map { it.id }.toSet())

    public fun folds(group: GroupKey): Boolean = group.id in folded

    public fun fold(
        group: GroupKey,
        isFolded: Boolean,
    ): HomeView = copy(folded = folded.with(group, isFolded))

    private fun List<String>.with(
        group: GroupKey,
        isIn: Boolean,
    ): List<String> = (this - group.id).let { if (isIn) (it + group.id).takeLast(MAX_GROUPS) else it }

    /** [groups] in the order the person gave them, then the ones without a place as they come. */
    internal fun inOrder(groups: List<GroupKey>): List<GroupKey> {
        val places = arranged.withIndex().associate { (place, id) -> id to place }
        return groups.sortedBy { places[it.id] ?: arranged.size }
    }

    /** The groups of other organizations and groupings keep their places behind these. */
    public fun arrange(groups: List<GroupKey>): HomeView {
        val ids = groups.map { it.id }
        return copy(arranged = (ids + (arranged - ids.toSet())).take(MAX_GROUPS))
    }

    public fun open(workspaceId: String): HomeView =
        copy(opened = (listOf(workspaceId) + (opened - workspaceId)).take(MAX_OPENED))

    internal fun encoded(): String = SavedJson.encodeToString(this)

    internal companion object {
        /** As on the Mac. Groups that are gone leave no other trace. */
        const val MAX_GROUPS = 256
        const val MAX_OPENED = 50

        /** A value that this version doesn't know falls back to where it starts, and the rest is kept. */
        private val SavedJson = Json(WireJson) { coerceInputValues = true }

        fun decoded(value: String): HomeView? =
            try {
                SavedJson.decodeFromString<HomeView>(value)
            } catch (_: SerializationException) {
                null
            }
    }
}
