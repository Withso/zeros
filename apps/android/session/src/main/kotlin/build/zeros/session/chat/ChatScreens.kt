package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import build.zeros.core.changes.ChangedFile
import build.zeros.core.changes.TurnChanges
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Helpers
import build.zeros.design.ZerosBack
import build.zeros.design.ZerosPill
import build.zeros.session.R
import kotlinx.coroutines.delay

/** The messages of a chat, for the place between the title and the field. */
@Composable
public fun ChatMessages(
    chat: OpenedChat,
    padding: PaddingValues,
    modifier: Modifier = Modifier,
    changes: @Composable (String) -> TurnChanges? = { null },
) {
    // Another chat in the same place begins at its own end.
    key(chat.id) {
        ChatContent(
            state = chat.shown,
            actions = chat,
            held = chat.held,
            pictures = chat.pictures,
            answer = { said, selection -> Answer(said.id, said.blocks, chat, selection = selection) },
            helpers = { ChatHelpers(it, chat) },
            modifier = modifier,
            changes = changes,
            goal = chat.goal,
            padding = padding,
            above = WindowInsets.statusBars.asPaddingValues().calculateTopPadding() + BAR,
            clock = chat.clock,
        )
    }
}

/** What stands below the title for as long as it is true, for the notice of the screen's frame. */
public fun noticeOf(chat: OpenedChat): (@Composable () -> Unit)? {
    if ((chat.shown as? ChatContentState.Messages)?.isMissingOlder != true) return null
    return {
        ZerosPill(
            stringResource(R.string.chat_missing_older),
            action = stringResource(R.string.chat_try_again),
            onClick = chat::loadOlder,
        )
    }
}

/** What goes on after the answer, for the place above the field. Nothing if there is nothing. */
@Composable
public fun ChatBackground(
    chat: OpenedChat,
    modifier: Modifier = Modifier,
) {
    val background = chat.page?.background ?: return
    var isOpen by rememberSaveable { mutableStateOf(true) }
    BackgroundCard(
        background = background,
        isOpen = isOpen,
        onToggle = { isOpen = !isOpen },
        onHelper = { chat.open(Opened.Kind.Helper, it) },
        onTask = { chat.open(Opened.Kind.Task, it) },
        onStop = chat::stop,
        modifier = modifier,
        stopping = chat.stopping,
        now = chat.clock,
    )
}

/**
 * The [screen] of a chat with everything that can be opened from its messages: the menu of a message, sheets, and pages
 * that cover the screen. Back closes one after the other.
 */
@Composable
public fun ChatScreens(
    chat: OpenedChat,
    /** The title of the chat. */
    title: String,
    modifier: Modifier = Modifier,
    /** The page of what the agent asks, such as its plan, by the id of the ask. */
    ask: @Composable (id: String, onClose: () -> Unit) -> Unit = { _, _ -> },
    /** What stands below the name of a file while the workspace sleeps, as "zeros · Asleep". */
    asleepLine: String? = null,
    draftFile: @Composable (id: String, onClose: () -> Unit) -> Unit = { _, _ -> },
    /** What the page of a file shows while the workspace sleeps. */
    asleep: @Composable () -> Unit,
    changes: @Composable (String) -> TurnChanges? = { null },
    onFile: ((TurnChanges, ChangedFile) -> Unit)? = null,
    screen: @Composable () -> Unit,
): Unit =
    key(chat.id) {
        Screens(chat, chat.page, title, modifier, ask, asleepLine, asleep, draftFile, changes, onFile, screen)
        val messages = chat.state as? ChatContentState.Messages
        ChatMenu(chat.held, chat, messages?.canBranch == true, messages?.canChange == true)
        Notice(chat)
    }

@Composable
private fun Screens(
    chat: OpenedChat,
    page: ChatPage?,
    title: String,
    modifier: Modifier,
    ask: @Composable (id: String, onClose: () -> Unit) -> Unit,
    asleepLine: String?,
    asleep: @Composable () -> Unit,
    draftFile: @Composable (id: String, onClose: () -> Unit) -> Unit,
    changes: @Composable (String) -> TurnChanges?,
    onFile: ((TurnChanges, ChangedFile) -> Unit)?,
    screen: @Composable () -> Unit,
) {
    val stack = chat.stack
    val messages = chat.shown as? ChatContentState.Messages
    val missing = remember(page, stack.all) { page?.let { stack.all.firstOrNull { !page.has(it) } } }
    // The saved tail may not reach the group whose sheet was open.
    LaunchedEffect(missing, messages?.hasOlder, messages?.isGettingNews, messages?.isMissingOlder) {
        if (missing == null || messages == null) return@LaunchedEffect
        if (missing.kind == Opened.Kind.Steps && (messages.hasOlder || messages.isGettingNews)) {
            if (!messages.isMissingOlder) chat.goTo(missing.id)
        } else {
            stack.close(missing)
        }
    }
    // Without its messages a chat has only what comes from the workspace.
    val current = if (page == null && !stack.page.kind.isFile) MESSAGES else stack.page
    val behind = if (current == stack.page) stack.behind else null
    val kept = rememberSaveableStateHolder()
    KeepOnly(stack.all, kept)

    fun sheetOn(opened: Opened): Opened? = stack.sheetOn(opened)?.takeIf { page != null && it != missing }
    val isTop = sheetOn(current) == null && !chat.held.isMenuOpen
    Box(modifier.fillMaxSize()) {
        ZerosBack(
            current = current,
            behind = behind,
            onBack = { stack.close(current) },
            isEnabled = isTop,
            // A photo that is pulled down shows what it lies on.
            isClear = current.kind == Opened.Kind.Photos || current.kind == Opened.Kind.Photo,
            isMoving = true,
        ) { opened ->
            kept.SaveableStateProvider(opened.toString()) {
                val sheet = sheetOn(opened)
                val isCovered = sheet != null || chat.held.isMenuOpen
                Box(if (isCovered) Modifier.clearAndSetSemantics {} else Modifier) {
                    if (opened == MESSAGES) {
                        screen()
                    } else {
                        OpenedPage(opened, page, chat, title, ask, asleep, asleepLine, draftFile)
                    }
                }
                val close: () -> Unit = { if (sheet != null) stack.close(sheet) }
                val group = sheet?.takeIf { it.kind == Opened.Kind.Steps }?.let { page?.group(it.id) }
                StepSheet(
                    group = group,
                    turn = group?.changedTurn?.let { changes(it) },
                    onFile =
                        onFile?.let { open ->
                            { turn, file ->
                                close()
                                open(turn, file)
                            }
                        },
                    onClose = close,
                    look = rememberStepLook(chat),
                    now = chat.clock,
                )
                DetailsSheet(
                    details = sheet?.takeIf { it.kind == Opened.Kind.Details }?.let { page?.details(it.id) },
                    onClose = close,
                    now = chat.clock,
                )
            }
        }
    }
}

/** What was closed begins anew when it is opened again. */
@Composable
private fun KeepOnly(
    opened: List<Opened>,
    kept: SaveableStateHolder,
) {
    val known = remember { mutableSetOf<Opened>() }
    LaunchedEffect(opened) {
        for (closed in known - opened.toSet()) kept.removeState(closed.toString())
        known.clear()
        known += opened
    }
}

/** A short word about what was just tried, over everything else. */
@Composable
private fun Notice(chat: OpenedChat) {
    val notice = chat.notice ?: return
    LaunchedEffect(notice) {
        delay(NOTICE)
        chat.notice = null
    }
    Box(Modifier.fillMaxWidth().statusBarsPadding().padding(top = BAR + 4.dp), Alignment.TopCenter) {
        ZerosPill(stringResource(notice.text))
    }
}

@Composable
private fun rememberStepLook(chat: OpenedChat): StepLook {
    val pictures = chat.pictures
    return remember(chat, pictures) {
        StepLook(
            openChange = { step, number -> chat.open(Opened.Kind.Change, step, number) },
            words = { step, blocks -> Answer(step, blocks, chat) },
            picture = { step, picture ->
                val seen = picture.asSeen()
                PictureBox(seen, remember(step, pictures) { pictures.of(step) }, {
                    val number =
                        chat.page
                            ?.pictures(step)
                            .orEmpty()
                            .indexOf(seen)
                    chat.open(Opened.Kind.Photos, step, number)
                })
            },
        )
    }
}

@Composable
internal fun ChatHelpers(
    helpers: Helpers,
    chat: OpenedChat,
): Unit = HelperCard(helpers.helpers, { chat.open(Opened.Kind.Helper, it) }, now = chat.clock)

private val BAR = 56.dp
private const val NOTICE = 2_500L
