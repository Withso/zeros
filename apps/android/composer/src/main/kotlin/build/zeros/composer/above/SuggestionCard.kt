package build.zeros.composer.above

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CollectionInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collectionInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.ComposerActions
import build.zeros.composer.R
import build.zeros.composer.field.FileKind
import build.zeros.composer.field.FileSign
import build.zeros.composer.field.size
import build.zeros.core.composer.CommandTab
import build.zeros.core.composer.Lettered
import build.zeros.core.composer.Sign
import build.zeros.core.composer.SlashCommand
import build.zeros.core.composer.Suggestion
import build.zeros.core.composer.SuggestionList
import build.zeros.core.composer.SuggestionMenu
import build.zeros.core.home.PullRequestState
import build.zeros.design.ZerosCard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType
import kotlinx.coroutines.flow.collectLatest

/** The best row is the lowest, closest to the thumb. The list grows upwards and scrolls when it is long. */
@Composable
internal fun SuggestionCard(
    menu: SuggestionMenu,
    actions: ComposerActions,
    modifier: Modifier = Modifier,
) {
    ZerosCard(modifier, padding = 1.dp) {
        menu.tab?.let { Tabs(it, actions::show) }
        val sleep = sleepingWorkspace()?.takeUnless { menu.typed.sign == Sign.Hash }
        if (sleep != null) {
            SleepingLine(sleep)
            if (menu.list !is SuggestionList.Rows) return@ZerosCard
        }
        when (val list = menu.list) {
            is SuggestionList.Rows -> {
                Rows(list, actions, menu.typed.query.contains('/'))
            }

            SuggestionList.Loading -> {
                Loading()
            }

            SuggestionList.ConnectGithub -> {
                Line(stringResource(R.string.composer_list_connect_github))
            }

            SuggestionList.NothingFound -> {
                val isCommand = menu.typed.sign == Sign.Slash
                Line(
                    stringResource(
                        if (isCommand) R.string.composer_list_no_command else R.string.composer_list_nothing,
                    ),
                )
            }

            SuggestionList.Unreachable -> {
                Line(
                    stringResource(
                        when (menu.typed.sign) {
                            Sign.At -> R.string.composer_list_files_failed
                            Sign.Slash -> R.string.composer_list_skills_failed
                            Sign.Hash -> R.string.composer_list_pull_requests_failed
                        },
                    ),
                    stringResource(R.string.composer_try_again),
                    actions::loadListAgain,
                )
            }

            SuggestionList.Asleep -> {
                Line(
                    stringResource(R.string.composer_list_asleep),
                    stringResource(R.string.composer_list_start),
                    actions::startWorkspace,
                )
            }
        }
    }
}

@Composable
private fun Rows(
    list: SuggestionList.Rows,
    actions: ComposerActions,
    insideFolder: Boolean,
) {
    val most = LocalWindowInfo.current.containerDpSize.height * MOST_HEIGHT
    val state = rememberLazyListState()
    val rows = list.rows
    val branchFirst = list.branchCount > 0
    val shown =
        if (branchFirst) {
            val count = list.branchCount
            rows.takeLast(count) + rows.dropLast(count).asReversed()
        } else {
            rows.asReversed()
        }
    val sizes = remember(list, actions) { mutableStateMapOf<String, Long>() }
    LaunchedEffect(list, actions, insideFolder) {
        val files = rows.asReversed()
        if (!insideFolder || files.none { it is Suggestion.File }) return@LaunchedEffect
        snapshotFlow {
            state.layoutInfo.visibleItemsInfo.mapNotNull { item ->
                (files.getOrNull(item.index) as? Suggestion.File)?.path
            }
        }.collectLatest { visible ->
            val missing = visible.filterNot(sizes::containsKey)
            if (missing.isNotEmpty()) sizes.putAll(actions.sizes(missing))
        }
    }
    LazyColumn(
        Modifier
            .fillMaxWidth()
            .heightIn(max = most)
            .padding(vertical = 4.dp)
            .semantics { collectionInfo = CollectionInfo(rows.size, 1) },
        state = state,
        reverseLayout = !branchFirst,
    ) {
        itemsIndexed(shown) { _, row ->
            val size = (row as? Suggestion.File)?.let { sizes[it.path] }
            SuggestionRow(row, size, isBest = row == rows.last()) { actions.pick(row) }
        }
    }
}

@Composable
private fun SuggestionRow(
    row: Suggestion,
    size: Long?,
    isBest: Boolean,
    onPick: () -> Unit,
) {
    val isWhole = (row as? Suggestion.Folder)?.use == Suggestion.Folder.Use.TakeWhole
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp)
            .clip(RowShape)
            .background(if (isBest) ZerosColors.border2 else Color.Transparent)
            .clickable(role = Role.Button, onClick = onPick)
            .semantics { selected = isBest }
            .heightIn(min = 44.dp)
            .padding(horizontal = 12.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        RowSign(row)
        Row(Modifier.weight(1f), Arrangement.spacedBy(8.dp)) {
            Text(
                row.title.bold,
                Modifier.alignByBaseline().then(if (size != null) Modifier.weight(1f, fill = false) else Modifier),
                ZerosColors.fg1,
                overflow = if (size != null) TextOverflow.MiddleEllipsis else TextOverflow.Ellipsis,
                maxLines = 1,
                style = NAME,
            )
            val detail =
                if (isWhole) {
                    AnnotatedString(stringResource(R.string.composer_list_whole_folder))
                } else {
                    row.detail.bold
                }
            if (size != null && detail.isEmpty()) {
                Text(
                    LocalResources.current.size(size),
                    Modifier.alignByBaseline(),
                    ZerosColors.fg3,
                    maxLines = 1,
                    style = DETAIL,
                )
            }
            if (detail.isNotEmpty()) {
                Text(
                    detail,
                    Modifier.weight(1f, fill = false).alignByBaseline(),
                    ZerosColors.fg3,
                    overflow = TextOverflow.MiddleEllipsis.takeIf { row is Suggestion.File } ?: TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = DETAIL,
                )
            }
        }
        if (row is Suggestion.PullRequest) {
            Text(stringResource(row.state.word), color = ZerosColors.fg3, maxLines = 1, style = ZerosType.note)
        }
    }
}

@Composable
private fun RowSign(row: Suggestion) {
    val kind = (row as? Suggestion.File)?.let { FileKind.of(it.path) }
    if (kind != null) {
        FileSign(kind, 18.dp)
        return
    }
    val icon =
        when (row) {
            is Suggestion.File -> R.drawable.ic_composer_file
            is Suggestion.Folder -> R.drawable.ic_composer_folder
            is Suggestion.PullRequest -> R.drawable.ic_composer_pull_request
            is Suggestion.Command -> row.command.kind.icon
        }
    val color = if (row is Suggestion.PullRequest) row.state.color else ZerosColors.fg2
    Icon(painterResource(icon), null, Modifier.size(17.dp), color)
}

private val SlashCommand.Kind.icon: Int
    get() = if (this == SlashCommand.Kind.Skill) R.drawable.ic_composer_book else R.drawable.ic_composer_command

/** The colors and words of Home. */
private val PullRequestState.color: Color
    get() =
        when (this) {
            PullRequestState.Merged -> ZerosColors.violetText
            PullRequestState.Closed -> ZerosColors.redText
            PullRequestState.Open -> ZerosColors.fg2
            PullRequestState.Draft -> ZerosColors.fg3
        }

private val PullRequestState.word: Int
    get() =
        when (this) {
            PullRequestState.Merged -> R.string.composer_pull_request_merged
            PullRequestState.Closed -> R.string.composer_pull_request_closed
            PullRequestState.Open -> R.string.composer_open
            PullRequestState.Draft -> R.string.composer_pull_request_draft
        }

private val Lettered.bold: AnnotatedString
    get() =
        AnnotatedString(
            text,
            typed.map { AnnotatedString.Range(SpanStyle(fontWeight = FontWeight.SemiBold), it.first, it.last + 1) },
        )

@Composable
private fun Tabs(
    tab: CommandTab,
    onTab: (CommandTab) -> Unit,
) {
    Row(
        Modifier.padding(start = 10.dp, top = 10.dp, end = 10.dp, bottom = 4.dp).selectableGroup(),
        Arrangement.spacedBy(4.dp),
    ) {
        for (other in CommandTab.entries) {
            val isChosen = other == tab
            Box(
                Modifier
                    .clip(CircleShape)
                    .background(if (isChosen) ZerosColors.border2 else Color.Transparent)
                    .selectable(isChosen, role = Role.Tab) { onTab(other) }
                    .heightIn(min = 30.dp)
                    .padding(horizontal = 12.dp),
                Alignment.Center,
            ) {
                Text(
                    stringResource(
                        when (other) {
                            CommandTab.All -> R.string.composer_list_all
                            CommandTab.Commands -> R.string.composer_list_commands
                            CommandTab.Skills -> R.string.composer_list_skills
                        },
                    ),
                    color = if (isChosen) ZerosColors.fg1 else ZerosColors.fg3,
                    style = ZerosType.small,
                )
            }
        }
    }
    HorizontalDivider(Modifier.padding(top = 2.dp), 1.dp, ZerosColors.border2)
}

/** Quiet rows in the size of the real ones. */
@Composable
private fun Loading() {
    val label = stringResource(R.string.composer_list_loading)
    Column(Modifier.padding(vertical = 4.dp).semantics { contentDescription = label }) {
        for (width in listOf(118, 164, 138, 96)) {
            Row(
                Modifier.heightIn(min = 44.dp).padding(horizontal = 16.dp),
                Arrangement.spacedBy(12.dp),
                Alignment.CenterVertically,
            ) {
                Spacer(Modifier.size(18.dp).background(ZerosColors.border2, RoundedCornerShape(6.dp)))
                Spacer(Modifier.size(width.dp, 11.dp).background(ZerosColors.border2, RoundedCornerShape(6.dp)))
                Spacer(
                    Modifier.size((width * .55f).dp, 11.dp).background(ZerosColors.border1, RoundedCornerShape(6.dp)),
                )
            }
        }
    }
}

/** Words in the place of a list, and what to do about them. */
@Composable
internal fun Line(
    text: String,
    action: String? = null,
    onAction: () -> Unit = {},
    end: Dp = 8.dp,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp)
            .heightIn(min = 48.dp)
            .padding(start = 16.dp, end = end),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, Modifier.weight(1f), ZerosColors.fg2, style = ZerosType.text)
        if (action != null) ZerosSmallButton(action, onAction, height = 32.dp)
    }
}

private val RowShape = RoundedCornerShape(16.dp)
private val NAME: TextStyle = ZerosType.text.copy(fontSize = 15.5.sp)
private val DETAIL: TextStyle = ZerosType.note.copy(fontSize = 13.5.sp)

/** Of the screen, so the last line of the chat stays in sight. */
private const val MOST_HEIGHT = .32f
