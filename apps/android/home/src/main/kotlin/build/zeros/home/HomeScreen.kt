package build.zeros.home

import android.icu.text.Collator
import android.icu.text.RuleBasedCollator
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.core.create.CreateState
import build.zeros.core.create.pendingRows
import build.zeros.core.create.withStarts
import build.zeros.core.home.Connection
import build.zeros.core.home.HomeContent
import build.zeros.core.home.HomeMenu
import build.zeros.core.home.HomeNotice
import build.zeros.core.home.HomeRow
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosFieldBox
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosRefresh
import build.zeros.design.ZerosTopBar
import build.zeros.design.ZerosType
import build.zeros.home.create.NewSessionScreen
import build.zeros.home.create.NewSessions
import build.zeros.home.create.SessionEditor
import kotlinx.coroutines.launch
import java.time.ZonedDateTime

/** A screen without a list. */
private class Quiet(
    @StringRes val text: Int,
    @StringRes val action: Int? = null,
    val onAction: () -> Unit = {},
)

/** The Mac's sidebar as a page: the organization's workspaces in groups, and the field for a new one. */
@Composable
internal fun HomeScreen(
    place: HomePlace.Inside,
    connection: Connection,
    now: ZonedDateTime,
    list: LazyListState,
    reading: Reading,
    hidesNotice: Boolean,
    actions: HomeActions,
    profile: Profile,
    onViewMenu: () -> Unit,
    onOpen: (HomeRow) -> Unit,
    creating: CreateState?,
    onPending: (String) -> Unit,
    draft: String,
    onCompose: (Boolean) -> Unit,
    onSearch: () -> Unit,
) {
    val known = place.state.shown
    val starts = remember(known, creating) { known.pendingRows(creating) }
    val state = remember(known, starts) { known.withStarts(starts) }
    val organization = place.organization
    val hasCloud = organization.workspaceCapabilities.cloud
    val names = rememberNames()
    val groups =
        remember(state, now.toLocalDate(), now.zone, names) {
            if (state.content == HomeContent.Rows) state.groups(now.toInstant(), now.zone, names) else emptyList()
        }

    val scope = rememberCoroutineScope()
    val pull = { if (connection != Connection.Offline) reading.start(Reading.Place.List) }

    val hasRows = starts.isNotEmpty() || groups.any { it.rows.isNotEmpty() }
    // What the filters leave of an old list says nothing about the new one.
    val isLoading = state.content == HomeContent.Loading || (place.state.earlier != null && !hasRows)
    val quiet =
        when (state.content) {
            HomeContent.Loading -> {
                null
            }

            HomeContent.Rows if hasRows -> {
                null
            }

            HomeContent.Rows -> {
                Quiet(R.string.home_no_matches, R.string.home_reset_filters) {
                    // Without a filter it is hidden sections that hold the workspaces back.
                    val sections = state.arrangement(now.toInstant(), now.zone).map { it.key }
                    val isFiltered = state.view.isChanged(HomeMenu.Filter, organization.id)
                    actions.change {
                        if (isFiltered) {
                            it.reset(
                                HomeMenu.Filter,
                                organization.id,
                            )
                        } else {
                            it.unhide(sections)
                        }
                    }
                }
            }

            HomeContent.Empty, HomeContent.OnlyArchived -> {
                if (!hasCloud && creating != null) {
                    null
                } else {
                    Quiet(if (hasCloud) R.string.home_empty else R.string.home_cloud_off)
                }
            }

            HomeContent.Unavailable -> {
                Quiet(connection.missed, R.string.home_try_again) { reading.start(Reading.Place.Button) }
            }
        }
    val notice =
        HomeNotice
            .of(
                state,
                connection,
                organization.isViewOnly,
            ).takeIf { reading.place != Reading.Place.List }
    val refresh = stringResource(R.string.home_refresh)

    Column {
        ZerosTopBar(Modifier.statusBarsPadding()) {
            ProfileButton(profile)
            if (hasCloud || state.content != HomeContent.Empty) {
                ZerosIconButton(R.drawable.ic_filter, stringResource(R.string.home_filter_button), onViewMenu)
            }
        }
        Middle {
            ZerosRefresh(
                isRefreshing = reading.place == Reading.Place.List,
                onRefresh = pull,
                label = stringResource(R.string.home_refreshing),
                modifier =
                    Modifier.fillMaxSize().semantics {
                        customActions =
                            listOf(
                                CustomAccessibilityAction(refresh) {
                                    pull()
                                    true
                                },
                            )
                    },
            ) {
                if (notice != null) {
                    Box(Modifier.fillMaxWidth().alpha(if (hidesNotice) 0f else 1f), Alignment.Center) {
                        ZerosPill(
                            stringResource(notice.word),
                            onClick = pull.takeIf { notice == HomeNotice.NotUpToDate },
                        )
                    }
                }
                when {
                    isLoading -> {
                        HomeSkeleton()
                    }

                    quiet == null -> {
                        WorkspaceList(
                            groups = groups,
                            starts = starts,
                            onPending = onPending,
                            view = state.view,
                            now = now,
                            list = list,
                            onFold = { key, isFolded -> actions.change { it.fold(key, isFolded) } },
                            onOpen = onOpen,
                        )
                    }

                    else -> {
                        val bars = topBarHeight()
                        // It doesn't scroll, but as a list it can be pulled down.
                        LazyColumn(Modifier.fillMaxSize()) {
                            item {
                                ZerosQuiet(
                                    text = stringResource(quiet.text),
                                    modifier = Modifier.fillParentMaxSize(),
                                    action = quiet.action?.let { stringResource(it) },
                                    busy = reading.place == Reading.Place.Button,
                                    above = if (notice == null) bars else bars + 48.dp,
                                    onAction = quiet.onAction,
                                )
                            }
                        }
                    }
                }
            }
        }
        // Only where the server lets this person start a workspace, and never under a list that couldn't be read.
        if (!hasCloud && creating != null) {
            DisabledComposer()
        } else if (hasCloud && !organization.isViewOnly && state.content != HomeContent.Unavailable) {
            Composer(draft, onCompose)
        }
        BottomMenu(Page.Home, onHome = { scope.launch { list.animateScrollToItem(0) } }, onSearch)
    }
}

/** The way to a new workspace. */
@Composable
private fun Composer(
    draft: String,
    open: (Boolean) -> Unit,
) {
    val onClick = { open(false) }
    ZerosFieldBox(Modifier.readableWidth().padding(horizontal = 12.dp, vertical = 4.dp)) {
        ZerosIconButton(R.drawable.ic_plus, stringResource(R.string.home_add), onClick, size = 20.dp)
        Text(
            text = draft.take(512).replace('\n', ' ').ifBlank { stringResource(R.string.home_composer) },
            modifier =
                Modifier
                    .weight(1f)
                    .clickable(role = Role.Button, onClick = onClick)
                    .heightIn(min = 48.dp)
                    .wrapContentHeight(),
            color = if (draft.isBlank()) ZerosColors.fg3 else ZerosColors.fg1,
            overflow = TextOverflow.Ellipsis,
            maxLines = 1,
            style = ZerosType.body,
        )
        if (draft.isBlank()) {
            ZerosIconButton(R.drawable.ic_mic, stringResource(R.string.home_dictate), { open(true) }, size = 20.dp)
        } else {
            ZerosIconButton(stringResource(R.string.create_title), onClick) {
                androidx.compose.material3.Icon(
                    androidx.compose.ui.res
                        .painterResource(build.zeros.composer.R.drawable.ic_composer_send),
                    null,
                    Modifier
                        .size(
                            32.dp,
                        ).background(ZerosColors.fg1, androidx.compose.foundation.shape.CircleShape)
                        .padding(7.dp),
                    ZerosColors.primaryButtonFg,
                )
            }
        }
    }
}

/** Puts names in order as people expect it in the language of the phone, and "Fix 2" before "Fix 10". */
@Composable
private fun rememberNames(): Comparator<String> {
    val locale = LocalConfiguration.current.locales[0]
    return remember(locale) {
        val collator = Collator.getInstance(locale)
        (collator as? RuleBasedCollator)?.numericCollation = true
        Comparator(collator::compare)
    }
}
