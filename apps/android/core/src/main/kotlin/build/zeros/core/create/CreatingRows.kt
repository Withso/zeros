package build.zeros.core.create

import build.zeros.core.Placement
import build.zeros.core.WorkspaceState
import build.zeros.core.home.GroupKey
import build.zeros.core.home.HomeContent
import build.zeros.core.home.HomeGroup
import build.zeros.core.home.HomeGrouping
import build.zeros.core.home.HomeRow
import build.zeros.core.home.HomeState
import build.zeros.core.home.HomeView
import build.zeros.core.home.WorkspaceOwner
import build.zeros.core.known

private val HomeRow.ownCloud get() = workspace.placement.known == Placement.Cloud && owner == WorkspaceOwner.Mine

public val PendingCreate.repositoryName: String? get() =
    selection.project
        ?.repositories
        ?.firstOrNull()
        ?.repository

public fun HomeState.pendingRows(state: CreateState?): List<PendingCreate> {
    val running =
        rows
            .filter {
                it.ownCloud && it.workspace.state.known == WorkspaceState.Running
            }.map { it.id.lowercase() }
            .toSet()
    return state
        ?.pending
        ?.values
        .orEmpty()
        .filter { item ->
            val name = item.repositoryName ?: return@filter false
            if (item.selection.organizationId != organizationId || item.nothingMade) return@filter false
            if ((item.stopped || !item.active) && item.workspaceId?.lowercase() in running) return@filter false
            if (view.grouping == HomeGrouping.Repository && view.hides(GroupKey.Repository(name))) return@filter false
            view.repositories[organizationId] == null || view.chooses(name, organizationId)
        }.sortedByDescending { it.startedAt }
}

public fun HomeState.withStarts(starts: List<PendingCreate>): HomeState {
    val ids = starts.mapNotNull { it.workspaceId?.lowercase() }.toSet()
    val kept =
        rows.filterNot {
            it.ownCloud && (
                it.id.lowercase() in ids ||
                    (
                        it.workspace.state.known == WorkspaceState.Failed &&
                            it.workspace.errorCode == "cloud_create_stopped"
                    )
            )
        }
    val next =
        when {
            starts.isNotEmpty() -> HomeContent.Rows
            kept.isEmpty() && rows.isNotEmpty() -> HomeContent.Empty
            else -> content
        }
    return if (kept.size == rows.size && next == content) this else copy(rows = kept, content = next)
}

/** Keep a repository’s position even when its last row became a pending start. */
public fun HomeView.withStarts(
    groups: List<HomeGroup>,
    starts: List<PendingCreate>,
): List<HomeGroup> {
    if (starts.isEmpty() || grouping != HomeGrouping.Repository) return groups
    val present = groups.associateBy { it.key.id }
    val new = starts.mapNotNull { it.repositoryName?.let(GroupKey::Repository) }
    val keys = (new + groups.map { it.key }).distinctBy { it.id }.filterNot { it == GroupKey.Archived || hides(it) }
    return inOrder(keys).map { present[it.id] ?: HomeGroup(it, emptyList()) } +
        listOfNotNull(present[GroupKey.Archived.id])
}
