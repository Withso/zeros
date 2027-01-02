package build.zeros.home

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import build.zeros.core.home.Connection
import build.zeros.core.home.HomeContent
import build.zeros.core.home.HomeRow
import build.zeros.core.home.HomeState
import build.zeros.design.ZerosChip
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosFieldBox
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosTextField
import build.zeros.design.ZerosType
import java.time.ZonedDateTime
import build.zeros.design.R as DesignR

/**
 * What was opened last until the person types, then every workspace that matches. It looks through what the phone has, so
 * it works offline.
 */
@Composable
internal fun SearchResults(
    state: HomeState,
    words: String,
    repository: String?,
    onRepository: (String?) -> Unit,
    list: LazyListState,
    connection: Connection,
    reading: Reading,
    now: ZonedDateTime,
    onOpen: (HomeRow) -> Unit,
    modifier: Modifier = Modifier,
) {
    val repositories = state.repositories
    // Once its last workspace is gone, no chip is left to undo the choice with.
    val chosen = repositories.find { it.equals(repository, ignoreCase = true) }
    val rows =
        remember(state, words, chosen) { if (words.isBlank()) state.recent(chosen) else state.search(words, chosen) }
    // Another question starts at the first answer.
    val question = "${chosen.orEmpty()} ${words.trim()}"
    var asked by rememberSaveable { mutableStateOf(question) }
    DisposableEffect(question) {
        if (question != asked) list.requestScrollToItem(0)
        asked = question
        onDispose {}
    }
    Column(modifier) {
        if (repositories.isNotEmpty()) RepositoryChips(repositories, chosen, onRepository)
        Box(Modifier.weight(1f)) {
            if (rows.isNotEmpty()) {
                Results(rows, state, hasHeading = words.isBlank(), list, now, onOpen)
            } else if (state.content == HomeContent.Unavailable) {
                ZerosQuiet(
                    text = stringResource(connection.missed),
                    action = stringResource(R.string.home_try_again),
                    busy = reading.place != null,
                    above = topBarHeight(),
                    onAction = { reading.start(Reading.Place.Button) },
                )
            } else if (words.isNotBlank() && state.content != HomeContent.Loading) {
                NothingFound(words.trim())
            }
        }
    }
}

@Composable
private fun Results(
    rows: List<HomeRow>,
    state: HomeState,
    hasHeading: Boolean,
    list: LazyListState,
    now: ZonedDateTime,
    onOpen: (HomeRow) -> Unit,
) {
    val focus = LocalFocusManager.current
    LaunchedEffect(list) {
        // Whoever scrolls wants to see more than what fits above the keyboard.
        snapshotFlow { list.isScrollInProgress }.collect { if (it) focus.clearFocus() }
    }
    KeepPlace(list, remember(rows, hasHeading) { listOfNotNull(RECENT.takeIf { hasHeading }) + rows.map { it.id } })
    val look = state.view.rowLook
    LazyColumn(Modifier.fillMaxSize().fadingEnd(), list, PaddingValues(bottom = 28.dp)) {
        if (hasHeading) {
            item(RECENT) {
                Text(
                    stringResource(R.string.home_recent),
                    Modifier
                        .heightIn(min = 36.dp)
                        .wrapContentHeight()
                        .padding(horizontal = 16.dp)
                        .semantics { heading() },
                    ZerosColors.fg2,
                    style = ZerosType.smallLabel,
                )
            }
        }
        items(rows, { it.id }) { WorkspaceRow(it, look, now, showsRepository = true, { onOpen(it) }) }
    }
}

@Composable
private fun RepositoryChips(
    repositories: List<String>,
    chosen: String?,
    onChoose: (String?) -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .selectableGroup(),
        Arrangement.spacedBy(8.dp),
    ) {
        ZerosChip(stringResource(R.string.home_all), chosen == null, { onChoose(null) })
        for (repository in repositories) {
            ZerosChip(repository.repositoryName, repository == chosen, { onChoose(repository) })
        }
    }
}

@Composable
private fun NothingFound(words: String) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 40.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Above a keyboard there can be less room than this.
        Spacer(Modifier.weight(1f, fill = false).height(56.dp))
        Icon(painterResource(DesignR.drawable.ic_search), null, Modifier.size(24.dp), ZerosColors.fg3)
        Spacer(Modifier.height(16.dp))
        Text(
            stringResource(R.string.home_no_results, words),
            Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            ZerosColors.fg2,
            textAlign = TextAlign.Center,
            style = ZerosType.body,
        )
    }
}

@Composable
internal fun SearchField(
    query: TextFieldState,
    focus: FocusRequester,
    modifier: Modifier = Modifier,
) {
    val manager = LocalFocusManager.current
    ZerosFieldBox(modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
        Icon(
            painterResource(DesignR.drawable.ic_search),
            contentDescription = null,
            modifier = Modifier.padding(start = 14.dp, end = 12.dp).size(20.dp),
            tint = ZerosColors.fg2,
        )
        ZerosTextField(
            query,
            stringResource(R.string.home_search_field),
            Modifier.weight(1f).heightIn(min = 48.dp).focusRequester(focus),
            // The answers are there already.
            onImeAction = { manager.clearFocus() },
        )
        if (query.text.isNotEmpty()) {
            ZerosIconButton(
                DesignR.drawable.ic_clear,
                stringResource(R.string.home_clear),
                { query.clearText() },
                size = 20.dp,
                color = ZerosColors.fg2,
            )
        }
    }
}

private const val RECENT = "recent"
