package build.zeros.core.home

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** By calendar day on this phone. */
public enum class Recency {
    Today,
    Yesterday,
    ThisWeek,
    ThisMonth,
    Older,
    ;

    internal companion object {
        fun of(
            at: Instant?,
            today: LocalDate,
            zone: ZoneId,
        ): Recency {
            val day = at?.atZone(zone)?.toLocalDate() ?: return Older
            return when {
                day >= today -> Today
                day >= today.minusDays(1) -> Yesterday
                day >= today.minusDays(6) -> ThisWeek
                day >= today.minusDays(29) -> ThisMonth
                else -> Older
            }
        }
    }
}

public sealed interface GroupKey {
    /** What a folded, hidden or moved group is remembered by. */
    public val id: String

    /** The one list without a heading. */
    public data object All : GroupKey {
        override val id: String get() = "all"
    }

    public data class Repository(
        /** `owner/name`. */
        val name: String,
    ) : GroupKey {
        override val id: String get() = "repository:${name.lowercase()}"
    }

    public data class Status(
        val status: AgentStatus,
    ) : GroupKey {
        override val id: String get() = "status:$status"
    }

    public data class Owner(
        val owner: WorkspaceOwner,
    ) : GroupKey {
        override val id: String get() = "owner:$owner"
    }

    public data class PullRequest(
        /** Null for the workspaces without one. */
        val state: PullRequestState?,
    ) : GroupKey {
        override val id: String get() = "pullRequest:$state"
    }

    public data class Updated(
        val recency: Recency,
    ) : GroupKey {
        override val id: String get() = "updated:$recency"
    }

    public data object Archived : GroupKey {
        override val id: String get() = "archived"
    }

    /** A group inside another one. */
    public data class Part(
        val whole: GroupKey,
        val part: GroupKey,
    ) : GroupKey {
        override val id: String get() = "${whole.id}/${part.id}"
    }
}

public data class HomeGroup(
    val key: GroupKey,
    val rows: List<HomeRow>,
    /** The same rows once more, split by the sub-group. */
    val parts: List<HomeGroup> = emptyList(),
)

/** A group to put in order or to hide. */
public data class ArrangedGroup(
    val key: GroupKey,
    /** Of all its workspaces, whatever the filters. Archived ones aren't counted. */
    val count: Int?,
)

/**
 * Puts Home's rows into groups. [rows] come with the latest first, and the repositories stand in the order of their
 * latest row whatever the order inside them.
 */
internal class HomeGroups(
    private val rows: List<HomeRow>,
    private val view: HomeView,
    private val today: LocalDate,
    private val zone: ZoneId,
) {
    /** The groups with something to show. Archived rows are one of their own, the last, which no filter changes. */
    fun shown(
        organizationId: String,
        names: Comparator<String>,
    ): List<HomeGroup> {
        val (archived, active) = rows.partition { it.isArchived }
        val isAnyRepository = view.repositories[organizationId] == null
        val inScope = active.filter { isAnyRepository || view.chooses(it.workspace.repository, organizationId) }
        val groups = Grouping(view.grouping, inScope)
        val parts = Grouping(view.subGrouping, inScope)
        val isSplit = view.grouping != HomeGrouping.None && view.subGrouping != HomeGrouping.None
        val fitting = inScope.filter(view::fits).sortedWith(order(names)).groupBy(groups::keyOf)
        val keepsEmpty = view.grouping == HomeGrouping.Repository && !view.hidesEmptyGroups
        return buildList {
            for (key in view.inOrder(groups.keys)) {
                val members = fitting[key].orEmpty()
                if (view.hides(key) || (members.isEmpty() && !keepsEmpty)) continue
                val split = if (isSplit) members.groupBy(parts::keyOf) else emptyMap()
                add(
                    HomeGroup(
                        key,
                        members,
                        parts.keys.mapNotNull { part -> split[part]?.let { HomeGroup(GroupKey.Part(key, part), it) } },
                    ),
                )
            }
            if (archived.isNotEmpty() && !view.hides(GroupKey.Archived)) add(HomeGroup(GroupKey.Archived, archived))
        }
    }

    /** Every group of the grouping, the hidden and the empty ones too. Archived stands last and can't be moved. */
    fun arrangement(): List<ArrangedGroup> {
        val active = rows.filterNot { it.isArchived }
        val groups = Grouping(view.grouping, active)
        val counts = active.groupingBy(groups::keyOf).eachCount()
        return view.inOrder(groups.keys).map { ArrangedGroup(it, counts[it] ?: 0) } +
            listOfNotNull(ArrangedGroup(GroupKey.Archived, null).takeIf { view.grouping == HomeGrouping.Status })
    }

    /** Rows that are alike keep the order they came in. */
    private fun order(names: Comparator<String>): Comparator<HomeRow> {
        val chosen =
            when (view.sort) {
                HomeSort.Updated -> compareByDescending(nullsFirst()) { row: HomeRow -> row.updatedAt }
                HomeSort.Created -> compareByDescending(nullsFirst()) { row: HomeRow -> row.createdAt }
                HomeSort.Name -> compareBy(names) { row: HomeRow -> row.name }
            }
        val directed = if (view.isReversed) chosen.reversed() else chosen
        if (!view.needsYouOnTop) return directed
        return compareBy<HomeRow> { it.status != AgentStatus.NeedsYou }.then(directed)
    }

    /** The groups of one grouping in the Mac's order, and the one a row belongs to. */
    private inner class Grouping(
        private val grouping: HomeGrouping,
        rows: List<HomeRow>,
    ) {
        /** The server can write a repository's owner in two ways. The first one names the group. */
        private val repositories = linkedMapOf<String, GroupKey>()

        val keys: List<GroupKey>

        init {
            if (grouping == HomeGrouping.Repository) {
                for (row in rows) {
                    val name = row.workspace.repository
                    if (name.lowercase() !in repositories) repositories[name.lowercase()] = GroupKey.Repository(name)
                }
            }
            keys =
                when (grouping) {
                    HomeGrouping.Repository -> repositories.values.toList()
                    HomeGrouping.Status -> AgentStatus.entries.map(GroupKey::Status)
                    HomeGrouping.Owner -> WorkspaceOwner.entries.map(GroupKey::Owner)
                    HomeGrouping.Recency -> Recency.entries.map(GroupKey::Updated)
                    HomeGrouping.PullRequest -> (PullRequestState.entries + null).map(GroupKey::PullRequest)
                    HomeGrouping.None -> listOf(GroupKey.All)
                }
        }

        fun keyOf(row: HomeRow): GroupKey =
            when (grouping) {
                HomeGrouping.Repository -> repositories.getValue(row.workspace.repository.lowercase())
                HomeGrouping.Status -> GroupKey.Status(row.status)
                HomeGrouping.Owner -> GroupKey.Owner(row.owner ?: WorkspaceOwner.Following)
                HomeGrouping.Recency -> GroupKey.Updated(Recency.of(row.updatedAt, today, zone))
                HomeGrouping.PullRequest -> GroupKey.PullRequest(row.pullRequests.firstOrNull()?.state)
                HomeGrouping.None -> GroupKey.All
            }
    }
}
