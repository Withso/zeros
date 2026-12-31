package build.zeros.composer.share

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.R
import build.zeros.core.chat.ChatAddress
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosFieldBox
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosTextField
import build.zeros.design.ZerosType
import kotlinx.coroutines.flow.drop
import build.zeros.design.R as DesignR

/**
 * "Add to a chat": the person picks where something goes that another app shared. Nothing is sent. [Sharing] has what
 * was shared. Back is up to whoever shows this, because it leads to the other app.
 */
@Composable
public fun ShareScreen(
    shared: SharedLook,
    chats: ShareChats,
    onClose: () -> Unit,
    onPick: (ChatAddress) -> Unit,
    /** For every letter, and once at the start. What is here is searched already, so this is for all other chats. */
    onSearch: (String) -> Unit,
    onTryAgain: () -> Unit,
    modifier: Modifier = Modifier,
    /** Something new begins with it. None where that isn't possible. */
    onNewSession: (() -> Unit)? = null,
    sessionFull: Boolean = false,
    /** Keeps the last line of a chat up to date, as long as its row is on the screen. */
    follow: suspend (ChatAddress) -> Unit = {},
) {
    val search = rememberTextFieldState()
    val currentOnSearch by rememberUpdatedState(onSearch)
    LaunchedEffect(search) { snapshotFlow { "${search.text}" }.collect { currentOnSearch(it) } }
    val words = "${search.text}"
    val groups = remember(chats, words) { chats.found(words) }
    val onNew = onNewSession.takeIf { words.isBlank() }
    val title = stringResource(R.string.composer_share_title)
    Box(modifier.fillMaxSize().background(ZerosColors.bg1).windowInsetsPadding(sides), Alignment.TopCenter) {
        Column(
            Modifier
                .widthIn(max = 640.dp)
                .fillMaxSize()
                .statusBarsPadding()
                .imePadding()
                .semantics { paneTitle = title },
        ) {
            TitleBar(title, onClose)
            SearchField(search)
            SharedTop(shared)
            if (sessionFull) {
                Text(
                    stringResource(R.string.composer_share_full),
                    Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    ZerosColors.fg2,
                    style = ZerosType.body,
                )
            }
            if (groups.isNullOrEmpty()) {
                onNew?.let { NewSessionRow(it) }
                NoChats(chats, words, onTryAgain)
            } else {
                ChatList(groups, words, onPick, onNew, follow)
            }
        }
    }
}

@Composable
private fun TitleBar(
    title: String,
    onClose: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ZerosIconButton(DesignR.drawable.ic_clear, stringResource(R.string.composer_close), onClose)
        Text(
            title,
            Modifier.weight(1f).padding(start = 2.dp, end = 12.dp).semantics { heading() },
            ZerosColors.fg1,
            overflow = TextOverflow.Ellipsis,
            maxLines = 1,
            style = ZerosType.barTitle,
        )
    }
}

@Composable
private fun SearchField(words: TextFieldState) {
    val focus = LocalFocusManager.current
    ZerosFieldBox(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 6.dp)) {
        Icon(
            painterResource(DesignR.drawable.ic_search),
            null,
            Modifier.padding(start = 17.dp, end = 10.dp).size(18.dp),
            ZerosColors.fg2,
        )
        ZerosTextField(
            words,
            stringResource(R.string.composer_share_search),
            Modifier.weight(1f).heightIn(min = 48.dp),
            // What was found is there already.
            onImeAction = { focus.clearFocus() },
        )
        if (words.text.isNotEmpty()) {
            ZerosIconButton(
                icon = DesignR.drawable.ic_clear,
                label = stringResource(R.string.composer_share_clear),
                onClick = { words.clearText() },
                size = 20.dp,
                color = ZerosColors.fg2,
            )
        }
    }
}

@Composable
private fun ChatList(
    groups: List<ShareChats.Group>,
    words: String,
    onPick: (ChatAddress) -> Unit,
    onNew: (() -> Unit)?,
    follow: suspend (ChatAddress) -> Unit,
) {
    val list = rememberLazyListState()
    val focus = LocalFocusManager.current
    val currentWords by rememberUpdatedState(words)
    LaunchedEffect(list) {
        // Other words start at the first chat that has them.
        snapshotFlow { currentWords }.drop(1).collect { list.requestScrollToItem(0) }
    }
    LaunchedEffect(list) {
        // Whoever scrolls wants to see more than what fits above the keyboard.
        snapshotFlow { list.isScrollInProgress }.collect { if (it) focus.clearFocus() }
    }
    val end = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding() + 12.dp
    LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(bottom = end)) {
        if (onNew != null) item("new") { NewSessionRow(onNew) }
        for (group in groups) {
            item("group ${group.workspace}") { GroupHeading(group.name) }
            items(group.chats, { group.address(it).shareId }) { chat ->
                val address = group.address(chat)
                LaunchedEffect(address) { follow(address) }
                ChatRow(chat) { onPick(address) }
            }
        }
    }
}

/** One line says why. */
@Composable
private fun NoChats(
    chats: ShareChats,
    words: String,
    onTryAgain: () -> Unit,
) {
    val hasFailed = chats.hasFailed && (chats.groups == null || words.isBlank())
    if (chats.groups == null && !hasFailed) return LoadingRows()
    // As long as the server still looks, nobody knows.
    if (chats.isBusy && !hasFailed) return
    ZerosQuiet(
        text =
            when {
                hasFailed -> stringResource(R.string.composer_share_failed)
                words.isBlank() -> stringResource(R.string.composer_share_none)
                else -> stringResource(R.string.composer_share_nothing, words.trim())
            },
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        action = stringResource(R.string.composer_try_again).takeIf { hasFailed },
        busy = chats.isBusy,
        above = ABOVE,
        onAction = onTryAgain,
    )
}

/** The phone's own edges at the sides, when it lies on its side. */
private val sides: WindowInsets
    @Composable get() = WindowInsets.systemBars.union(WindowInsets.displayCutout).only(WindowInsetsSides.Horizontal)

/** The bar, the field and one file. */
private val ABOVE = 234.dp
