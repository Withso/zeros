package build.zeros.home

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.core.home.Connection
import build.zeros.core.home.HomeRow
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosTab
import build.zeros.design.ZerosTabBar
import build.zeros.design.ZerosTopBar
import build.zeros.design.ZerosType
import kotlinx.coroutines.delay
import java.time.ZonedDateTime

/** The screens inside one organization. What each of them shows stays while the person is on another one. */
@Composable
internal fun InsideScreens(
    place: HomePlace.Inside,
    page: Page,
    onPage: (Page) -> Unit,
    connection: Connection,
    actions: HomeActions,
    clock: () -> ZonedDateTime,
    profile: Profile,
    onViewMenu: () -> Unit,
) {
    val now = rememberNow(clock)
    val icons = rememberUpdatedState(place.icons)
    val logos = remember(actions) { RepositoryLogos(icons, actions::look) }
    val list = rememberLazyListState()
    var notYetTaps by remember { mutableIntStateOf(0) }
    var isNotYet by remember { mutableStateOf(false) }
    LaunchedEffect(notYetTaps) {
        if (notYetTaps == 0) return@LaunchedEffect
        isNotYet = true
        delay(NOT_YET)
        isNotYet = false
    }
    val open: (HomeRow) -> Unit = {
        actions.open(it.id)
        notYetTaps++
    }

    CompositionLocalProvider(LocalRepositoryLogos provides logos) {
        Box {
            when (page) {
                Page.Search -> {
                    SearchScreen(place, now, open, profile) { onPage(Page.Home) }
                }

                Page.Reorder -> {
                    ReorderScreen(place, now, actions) { onPage(Page.Home) }
                }

                Page.Home, Page.Settings -> {
                    HomeScreen(
                        place = place,
                        connection = connection,
                        now = now,
                        list = list,
                        hidesNotice = isNotYet,
                        actions = actions,
                        profile = profile,
                        onViewMenu = onViewMenu,
                        onOpen = open,
                        onCompose = { notYetTaps++ },
                        onSearch = { onPage(Page.Search) },
                    )
                }
            }
            // A later version opens the workspace, or takes the message.
            if (isNotYet) {
                ZerosPill(
                    stringResource(R.string.home_not_yet),
                    Modifier.align(Alignment.TopCenter).statusBarsPadding().padding(top = 64.dp),
                )
            }
        }
    }
}

@Composable
private fun SearchScreen(
    place: HomePlace.Inside,
    now: ZonedDateTime,
    onOpen: (HomeRow) -> Unit,
    profile: Profile,
    onHome: () -> Unit,
) {
    val query = rememberTextFieldState()
    var repository by rememberSaveable { mutableStateOf<String?>(null) }
    val field = remember { FocusRequester() }
    Column {
        ZerosTopBar(Modifier.statusBarsPadding()) { ProfileButton(profile) }
        Middle {
            SearchResults(place.state, query.text.toString(), repository, { repository = it }, now, onOpen)
        }
        SearchField(query, field, Modifier.readableWidth())
        BottomMenu(Page.Search, onHome, onSearch = { field.requestFocus() })
    }
}

@Composable
private fun ReorderScreen(
    place: HomePlace.Inside,
    now: ZonedDateTime,
    actions: HomeActions,
    onDone: () -> Unit,
) {
    val state = place.state
    Column {
        BackBar(onDone) {
            Text(
                stringResource(R.string.home_done),
                Modifier
                    .clickable(role = Role.Button, onClick = onDone)
                    .heightIn(min = 48.dp)
                    .wrapContentHeight()
                    .padding(horizontal = 16.dp),
                ZerosColors.fg1,
                style = ZerosType.label,
            )
        }
        Middle {
            ReorderList(
                sections = remember(state, now.toLocalDate()) { state.arrangement(now.toInstant(), now.zone) },
                hides = state.view::hides,
                onArrange = { keys -> actions.change { it.arrange(keys) } },
                onHide = { key, isHidden -> actions.change { it.hide(key, isHidden) } },
                modifier = Modifier.navigationBarsPadding(),
            )
        }
    }
}

/** The way between the two main screens. A tap on the one that is open brings its start back. */
@Composable
internal fun BottomMenu(
    page: Page,
    onHome: () -> Unit,
    onSearch: () -> Unit,
) {
    val keyboard = WindowInsets.ime
    ZerosTabBar(
        // It waits below the keyboard, which lifts only what stands above this menu.
        Modifier
            .layout { measurable, constraints ->
                val bar = measurable.measure(constraints)
                val height = maxOf(bar.height, keyboard.getBottom(this))
                layout(bar.width, height) { bar.place(0, height - bar.height) }
            }.navigationBarsPadding(),
    ) {
        ZerosTab(
            stringResource(R.string.home_home),
            R.drawable.ic_tab_home,
            R.drawable.ic_tab_home_chosen,
            isChosen = page == Page.Home,
            onClick = onHome,
        )
        ZerosTab(
            stringResource(R.string.home_search),
            R.drawable.ic_tab_search,
            R.drawable.ic_tab_search_chosen,
            isChosen = page == Page.Search,
            onClick = onSearch,
        )
    }
}

/** What stands between the bars. */
@Composable
internal fun ColumnScope.Middle(content: @Composable () -> Unit) {
    Box(Modifier.weight(1f).readableWidth()) { content() }
}

/** On a tablet a row that goes from one edge to the other is hard to read. */
internal fun Modifier.readableWidth(): Modifier =
    fillMaxWidth().wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = 640.dp).fillMaxWidth()

/** The time for the ages of the rows. It goes on every minute while the app is on screen. */
@Composable
private fun rememberNow(clock: () -> ZonedDateTime): ZonedDateTime {
    var now by remember { mutableStateOf(clock()) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(clock, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                now = clock()
                delay(MINUTE)
            }
        }
    }
    return now
}

private const val MINUTE = 60_000L
private const val NOT_YET = 2_500L
