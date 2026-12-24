package build.zeros.home

import android.icu.text.Collator
import android.icu.text.RuleBasedCollator
import androidx.annotation.StringRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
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
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.ZonedDateTime

/** What a read that the person asked for shows while it runs. */
private enum class Read {
    /** The loader above the list. */
    Pulled,

    /** The loader in the button of an empty screen. */
    Button,
}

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
    hidesNotice: Boolean,
    actions: HomeActions,
    profile: Profile,
    onViewMenu: () -> Unit,
    onOpen: (HomeRow) -> Unit,
    onCompose: () -> Unit,
    onSearch: () -> Unit,
) {
    val state = place.state
    val organization = place.organization
    val hasCloud = organization.workspaceCapabilities.cloud
    val names = rememberNames()
    val groups =
        remember(state, now.toLocalDate(), now.zone, names) {
            if (state.content == HomeContent.Rows) state.groups(now.toInstant(), now.zone, names) else emptyList()
        }

    val scope = rememberCoroutineScope()
    var read by remember { mutableStateOf<Read?>(null) }
    val start = { next: Read ->
        if (read == null) {
            read = next
            scope.launch {
                try {
                    coroutineScope {
                        // Shorter, the loader would only flash.
                        launch { delay(LEAST) }
                        actions.refresh()
                    }
                } finally {
                    read = null
                }
            }
        }
    }
    val pull = { if (connection != Connection.Offline) start(Read.Pulled) }

    val quiet =
        when (state.content) {
            HomeContent.Loading -> {
                null
            }

            HomeContent.Rows if groups.any { it.rows.isNotEmpty() } -> {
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

            HomeContent.Empty -> {
                Quiet(if (hasCloud) R.string.home_empty else R.string.home_cloud_off)
            }

            HomeContent.Unavailable -> {
                val isOffline = connection == Connection.Offline
                Quiet(if (isOffline) R.string.home_offline else R.string.home_missed, R.string.home_try_again) {
                    start(Read.Button)
                }
            }
        }
    val notice = HomeNotice.of(state, connection, organization.isViewOnly).takeIf { read != Read.Pulled }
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
                isRefreshing = read == Read.Pulled,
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
                    state.content == HomeContent.Loading -> {
                        HomeSkeleton()
                    }

                    quiet == null -> {
                        WorkspaceList(
                            groups = groups,
                            view = state.view,
                            now = now,
                            list = list,
                            onFold = { key, isFolded -> actions.change { it.fold(key, isFolded) } },
                            onOpen = onOpen,
                        )
                    }

                    else -> {
                        val bars = WindowInsets.statusBars.asPaddingValues().calculateTopPadding() + 64.dp
                        // It doesn't scroll, but as a list it can be pulled down.
                        LazyColumn(Modifier.fillMaxSize()) {
                            item {
                                ZerosQuiet(
                                    text = stringResource(quiet.text),
                                    modifier = Modifier.fillParentMaxSize(),
                                    action = quiet.action?.let { stringResource(it) },
                                    busy = read == Read.Button,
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
        if (hasCloud && !organization.isViewOnly && state.content != HomeContent.Unavailable) Composer(onCompose)
        BottomMenu(Page.Home, onHome = { scope.launch { list.animateScrollToItem(0) } }, onSearch)
    }
}

/** The way to a new workspace. */
@Composable
private fun Composer(onClick: () -> Unit) {
    ZerosFieldBox(Modifier.readableWidth().padding(start = 12.dp, top = 4.dp, end = 12.dp, bottom = 8.dp)) {
        ZerosIconButton(R.drawable.ic_plus, stringResource(R.string.home_add), onClick)
        Text(
            text = stringResource(R.string.home_composer),
            modifier =
                Modifier
                    .weight(1f)
                    .clickable(role = Role.Button, onClick = onClick)
                    .heightIn(min = 48.dp)
                    .wrapContentHeight(),
            color = ZerosColors.fg3,
            overflow = TextOverflow.Ellipsis,
            maxLines = 1,
            style = ZerosType.body,
        )
        ZerosIconButton(R.drawable.ic_mic, stringResource(R.string.home_dictate), onClick, size = 21.dp)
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

private const val LEAST = 500L
