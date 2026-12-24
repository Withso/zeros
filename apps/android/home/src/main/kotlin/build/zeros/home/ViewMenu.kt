package build.zeros.home

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import build.zeros.core.home.AgentStatus
import build.zeros.core.home.HomeGrouping
import build.zeros.core.home.HomeMenu
import build.zeros.core.home.HomeSort
import build.zeros.core.home.HomeState
import build.zeros.core.home.HomeView
import build.zeros.core.home.PullRequestState
import build.zeros.core.home.WorkspaceOwner
import build.zeros.design.ZerosMenuBack
import build.zeros.design.ZerosMenuItem
import build.zeros.design.ZerosMenuLabel
import build.zeros.design.ZerosMenuLine
import build.zeros.design.ZerosMenuRole

/** The menu that opened this one. */
internal val HomeMenu.parent: HomeMenu?
    get() =
        when (this) {
            HomeMenu.All -> null
            HomeMenu.Sort, HomeMenu.Filter, HomeMenu.Group, HomeMenu.Show -> HomeMenu.All
            HomeMenu.Statuses, HomeMenu.Repositories, HomeMenu.PullRequests, HomeMenu.Owners -> HomeMenu.Filter
            HomeMenu.SubGroup -> HomeMenu.Group
        }

/** One level of the Mac's View menu. A choice leaves it open, so the list changes behind it. */
@Composable
internal fun ViewMenu(
    menu: HomeMenu,
    state: HomeState,
    onMenu: (HomeMenu) -> Unit,
    onChange: ((HomeView) -> HomeView) -> Unit,
    onReorder: () -> Unit,
) {
    val parent = menu.parent
    if (parent != null) {
        ZerosMenuBack(stringResource(menu.title), stringResource(R.string.home_back_to_menu)) { onMenu(parent) }
    }
    with(ViewMenuScope(state, onMenu, onChange)) {
        when (menu) {
            HomeMenu.All -> All()
            HomeMenu.Sort -> Sort()
            HomeMenu.Filter -> Filter()
            HomeMenu.Statuses -> Statuses()
            HomeMenu.Repositories -> Repositories()
            HomeMenu.PullRequests -> PullRequests()
            HomeMenu.Owners -> Owners()
            HomeMenu.Group -> Group(onReorder)
            HomeMenu.SubGroup -> SubGroup()
            HomeMenu.Show -> Show()
        }
        ZerosMenuLine()
        ZerosMenuItem(
            text = stringResource(R.string.home_view_reset),
            onClick = { onChange { it.reset(menu, state.organizationId) } },
            icon = R.drawable.ic_reset,
            isEnabled = state.view.isChanged(menu, state.organizationId),
        )
    }
}

private class ViewMenuScope(
    private val state: HomeState,
    private val onMenu: (HomeMenu) -> Unit,
    private val onChange: ((HomeView) -> HomeView) -> Unit,
) {
    private val view = state.view
    private val groupings = HomeGrouping.entries.filter { it != HomeGrouping.Owner || state.sharesTeam }

    @Composable
    fun All() {
        Opens(HomeMenu.Sort)
        Opens(HomeMenu.Filter)
        Opens(HomeMenu.Group)
        Opens(HomeMenu.Show)
        ZerosMenuLine()
        Switch(R.string.home_view_compact, R.drawable.ic_compact, view.isCompact) { copy(isCompact = it) }
        // Grouped by status, the archived workspaces are a group of their own.
        val hasGroup = view.grouping == HomeGrouping.Status
        Switch(
            R.string.home_view_archived,
            R.drawable.ic_archive,
            isOn = view.showsArchived && !hasGroup,
            isEnabled = !hasGroup,
        ) { copy(showsArchived = it) }
    }

    @Composable
    fun Sort() {
        Choice(R.string.home_view_last_updated, view.sort == HomeSort.Updated) { copy(sort = HomeSort.Updated) }
        Choice(R.string.home_view_created, view.sort == HomeSort.Created) { copy(sort = HomeSort.Created) }
        Choice(R.string.home_view_name, view.sort == HomeSort.Name) { copy(sort = HomeSort.Name) }
        ZerosMenuLine()
        val isByName = view.sort == HomeSort.Name
        Choice(if (isByName) R.string.home_view_ascending else R.string.home_view_newest, !view.isReversed) {
            copy(isReversed = false)
        }
        Choice(if (isByName) R.string.home_view_descending else R.string.home_view_oldest, view.isReversed) {
            copy(isReversed = true)
        }
        ZerosMenuLine()
        Switch(R.string.home_view_needs_you_on_top, null, view.needsYouOnTop) { copy(needsYouOnTop = it) }
    }

    @Composable
    fun Filter() {
        Opens(HomeMenu.Statuses)
        Opens(HomeMenu.Repositories)
        Opens(HomeMenu.PullRequests)
        if (state.sharesTeam) Opens(HomeMenu.Owners)
        ZerosMenuLine()
        Switch(R.string.home_view_unread_only, R.drawable.ic_unread, view.unreadOnly) { copy(unreadOnly = it) }
        Switch(R.string.home_view_draft_only, R.drawable.ic_pencil, view.draftOnly) { copy(draftOnly = it) }
    }

    @Composable
    fun Statuses() {
        for (status in AgentStatus.entries) {
            Switch(status.title, null, status in view.statuses) { copy(statuses = statuses.with(status, it)) }
        }
    }

    @Composable
    fun Repositories() {
        val organization = state.organizationId
        for (repository in state.filterRepositories) {
            val isOn = view.chooses(repository, organization)
            ZerosMenuItem(
                text = repository,
                onClick = { onChange { it.choose(repository, !isOn, organization) } },
                role = ZerosMenuRole.Switch(isOn),
            )
        }
    }

    @Composable
    fun PullRequests() {
        for (state in PULL_REQUEST_STATES) {
            Switch(state.title, null, state in view.pullRequests) { copy(pullRequests = pullRequests.with(state, it)) }
        }
    }

    @Composable
    fun Owners() {
        for (owner in WorkspaceOwner.entries) {
            Switch(owner.title, null, owner in view.owners) { copy(owners = owners.with(owner, it)) }
        }
    }

    @Composable
    fun Group(onReorder: () -> Unit) {
        for (grouping in groupings) {
            Choice(grouping.title, view.grouping == grouping, grouping.icon) { groupedBy(grouping) }
        }
        ZerosMenuLine()
        if (view.grouping != HomeGrouping.None) Opens(HomeMenu.SubGroup)
        ZerosMenuItem(
            text = stringResource(R.string.home_view_reorder),
            onClick = onReorder,
            icon = R.drawable.ic_grip,
            isEnabled = view.grouping != HomeGrouping.None,
        )
        Switch(R.string.home_view_hide_empty, R.drawable.ic_eye_off, view.hidesEmptyGroups) {
            copy(hidesEmptyGroups = it)
        }
    }

    @Composable
    fun SubGroup() {
        val others = groupings.filter { it != HomeGrouping.None && it != view.grouping }
        for (grouping in listOf(HomeGrouping.None) + others) {
            Choice(grouping.title, view.subGrouping == grouping, grouping.icon) { copy(subGrouping = grouping) }
        }
    }

    @Composable
    fun Show() {
        ZerosMenuLabel(stringResource(R.string.home_view_always))
        Switch(R.string.home_view_status, R.drawable.ic_status, isOn = true, isEnabled = false) { this }
        Switch(R.string.home_view_pull_requests, R.drawable.ic_pull_request, isOn = true, isEnabled = false) { this }
        Switch(R.string.home_view_last_updated, R.drawable.ic_clock, isOn = true, isEnabled = false) { this }
        ZerosMenuLine()
        // A compact row has no line for it.
        Switch(
            R.string.home_view_project_name,
            R.drawable.ic_project,
            isOn = view.showsProjectName,
            isEnabled = !view.isCompact,
        ) { copy(showsProjectName = it) }
    }

    @Composable
    private fun Opens(menu: HomeMenu) {
        ZerosMenuItem(
            text = stringResource(menu.title),
            onClick = { onMenu(menu) },
            icon = menu.icon,
            role = ZerosMenuRole.Opens,
        )
    }

    @Composable
    private fun Choice(
        @StringRes text: Int,
        isChosen: Boolean,
        @DrawableRes icon: Int? = null,
        choose: HomeView.() -> HomeView,
    ) {
        ZerosMenuItem(
            text = stringResource(text),
            onClick = { onChange(choose) },
            icon = icon,
            role = ZerosMenuRole.Choice(isChosen),
        )
    }

    @Composable
    private fun Switch(
        @StringRes text: Int,
        @DrawableRes icon: Int?,
        isOn: Boolean,
        isEnabled: Boolean = true,
        switch: HomeView.(Boolean) -> HomeView,
    ) {
        ZerosMenuItem(
            text = stringResource(text),
            // It sets what it shows and never turns around what is saved.
            onClick = { onChange { it.switch(!isOn) } },
            icon = icon,
            role = ZerosMenuRole.Switch(isOn),
            isEnabled = isEnabled,
        )
    }
}

/** In the order of the Mac's menu. */
private val PULL_REQUEST_STATES =
    listOf(null, PullRequestState.Draft, PullRequestState.Open, PullRequestState.Merged, PullRequestState.Closed)

private fun <T> Set<T>.with(
    value: T,
    isIn: Boolean,
): Set<T> = if (isIn) this + value else this - value

@get:StringRes
internal val HomeMenu.title: Int
    get() =
        when (this) {
            HomeMenu.All -> R.string.home_view
            HomeMenu.Sort -> R.string.home_view_sort
            HomeMenu.Filter -> R.string.home_view_filter
            HomeMenu.Statuses -> R.string.home_view_status
            HomeMenu.Repositories -> R.string.home_view_repository
            HomeMenu.PullRequests -> R.string.home_view_pr_state
            HomeMenu.Owners -> R.string.home_view_owner
            HomeMenu.Group -> R.string.home_view_group
            HomeMenu.SubGroup -> R.string.home_view_sub_group
            HomeMenu.Show -> R.string.home_view_show
        }

@get:DrawableRes
private val HomeMenu.icon: Int
    get() =
        when (this) {
            HomeMenu.All, HomeMenu.Filter -> R.drawable.ic_filter
            HomeMenu.Sort -> R.drawable.ic_sort
            HomeMenu.Statuses -> R.drawable.ic_status
            HomeMenu.Repositories -> R.drawable.ic_repository
            HomeMenu.PullRequests -> R.drawable.ic_pull_request
            HomeMenu.Owners -> R.drawable.ic_owner
            HomeMenu.Group -> R.drawable.ic_group
            HomeMenu.SubGroup -> R.drawable.ic_layers
            HomeMenu.Show -> R.drawable.ic_eye
        }

@get:StringRes
private val HomeGrouping.title: Int
    get() =
        when (this) {
            HomeGrouping.Repository -> R.string.home_view_repository
            HomeGrouping.Status -> R.string.home_view_status
            HomeGrouping.Owner -> R.string.home_view_owner
            HomeGrouping.Recency -> R.string.home_view_recency
            HomeGrouping.PullRequest -> R.string.home_view_pr_state
            HomeGrouping.None -> R.string.home_view_none
        }

@get:DrawableRes
private val HomeGrouping.icon: Int
    get() =
        when (this) {
            HomeGrouping.Repository -> R.drawable.ic_repository
            HomeGrouping.Status -> R.drawable.ic_status
            HomeGrouping.Owner -> R.drawable.ic_owner
            HomeGrouping.Recency -> R.drawable.ic_recency
            HomeGrouping.PullRequest -> R.drawable.ic_pull_request
            HomeGrouping.None -> R.drawable.ic_minus
        }
