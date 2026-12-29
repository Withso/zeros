package build.zeros.session.chat

import android.content.Context
import android.graphics.BitmapFactory
import android.text.format.DateFormat
import android.webkit.MimeTypeMap
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.composer.above.sleepingWorkspace
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.blocksOf
import build.zeros.core.markdown.isPicture
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Said
import build.zeros.session.above.DecidedPlanScreen
import build.zeros.session.workspace.StepChange
import build.zeros.session.workspace.WorkspaceAsleepPage
import build.zeros.session.workspace.WorkspacePage
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.Date
import build.zeros.core.turns.Box as StepBox

/** What an agent wrote, with everything that can be opened from it. */
@Composable
internal fun Answer(
    /** The message or the step that it stands in. */
    owner: String,
    blocks: List<Block>,
    chat: OpenedChat,
    selection: SelectionState? = null,
) {
    val pictures = chat.pictures
    val actions =
        remember(owner, chat, pictures) {
            AnswerActions(
                open = chat::follow,
                openWide = {
                    val number =
                        chat.page
                            ?.wide(owner)
                            .orEmpty()
                            .indexOf(it)
                    chat.open(Opened.Kind.Wide, owner, number)
                },
                openPicture = {
                    val number =
                        chat.page
                            ?.pictures(owner)
                            .orEmpty()
                            .indexOf(it)
                    chat.open(Opened.Kind.Photos, owner, number)
                },
                pictures = pictures.of(owner),
            )
        }
    AnswerText(blocks, actions, selection = selection)
}

/** A page of its own that was opened from the chat. Empty until the chat is here again. */
@Composable
internal fun OpenedPage(
    opened: Opened,
    page: ChatPage?,
    chat: OpenedChat,
    /** The title of the chat. */
    title: String,
    /** The plan or the changes of an ask, by its id. */
    ask: @Composable (id: String, onClose: () -> Unit) -> Unit,
    /** What a file shows while the workspace sleeps, and what stands below its name then. */
    content: @Composable () -> Unit,
    asleep: String?,
    draftFile: @Composable (id: String, onClose: () -> Unit) -> Unit,
) {
    val close: () -> Unit = { chat.stack.close(opened) }
    when (opened.kind) {
        Opened.Kind.Helper -> {
            page?.helper(opened.id)?.let { helper ->
                HelperScreen(helper, title, close) { HelperItem(it, chat) }
            }
        }

        Opened.Kind.Task -> {
            TaskPage(opened.id, page, chat, close)
        }

        Opened.Kind.Plan -> {
            page?.plan(opened.id)?.let { plan ->
                DecidedPlanScreen(title, close, { chat.copy(plan.text) }) { modifier ->
                    Box(modifier) { Answer(opened.id, remember(plan) { blocksOf(plan.text) }, chat) }
                }
            }
        }

        Opened.Kind.Change -> {
            val step = page?.step(opened.id) ?: return
            val change = step.boxes.getOrNull(opened.number) as? StepBox.Change ?: return
            val changes =
                page
                    .group(step.id)
                    ?.steps
                    .orEmpty()
                    .flatMap { it.boxes.filterIsInstance<StepBox.Change>() }
            val index = changes.indexOfFirst { it === change }
            if (index < 0) {
                StepChange(listOf(change), 0, step.subject, close)
            } else {
                StepChange(changes, index, step.subject, close)
            }
        }

        Opened.Kind.Wide -> {
            val time = page?.said(opened.id)?.let { timeOfDay(it.at) }
            when (val block = page?.wide(opened.id)?.getOrNull(opened.number)) {
                is Block.Table -> WideTable(block, time, chat::follow, close)
                is Block.Code -> WideCode(block, time, close)
                is Block.Chart -> WideChart(block, time, chat::follow, close)
                else -> Unit
            }
        }

        Opened.Kind.Photos -> {
            val photos = page?.pictures(opened.id).orEmpty()
            if (opened.number < photos.size) PhotoPage(photos, opened.number, opened.id, chat, close)
        }

        Opened.Kind.Photo -> {
            FilePhotoPage(opened.id, chat, close, asleep, content)
        }

        Opened.Kind.File -> {
            FilePage(opened, chat, close, asleep, content)
        }

        Opened.Kind.DraftFile -> {
            draftFile(opened.id, close)
        }

        Opened.Kind.Ask -> {
            ask(opened.id, close)
        }

        Opened.Kind.Messages, Opened.Kind.Steps, Opened.Kind.Details -> {}
    }
}

@Composable
private fun HelperItem(
    item: ChatItem,
    chat: OpenedChat,
) {
    if (item is Said) {
        Box(Modifier.padding(horizontal = 16.dp)) { Answer(item.id, item.blocks, chat) }
    } else {
        WorkItem(item, chat, chat.clock) { ChatHelpers(it, chat) }
    }
}

@Composable
private fun TaskPage(
    id: String,
    page: ChatPage?,
    chat: OpenedChat,
    close: () -> Unit,
) {
    val task = page?.task(id) ?: return
    val sleep = sleepingWorkspace()
    val output by rememberCollected<TaskOutput>(
        TaskOutput.Loading,
        chat,
        id,
        { it is TaskOutput.Printed },
        sleep == null,
    ) {
        chat.sources.output(id)
    }
    if (sleep != null && output !is TaskOutput.Printed) {
        WorkspacePage(task.name, close) { WorkspaceAsleepPage(sleep) }
        return
    }
    TaskScreen(
        task = task,
        output = output,
        onBack = close,
        onStop = { chat.stop(id) },
        isStopping = id in chat.stopping,
        sleep = sleep,
        now = chat.clock,
    )
}

@Composable
private fun FilePage(
    opened: Opened,
    chat: OpenedChat,
    close: () -> Unit,
    asleep: String?,
    content: @Composable () -> Unit,
) {
    val path = opened.id
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var state by rememberFile(path, chat)
    LaunchedEffect(state) {
        if (state != FileState.Foreign) return@LaunchedEffect
        val bytes = chat.sources.bytes(path)
        // Android opens nothing for an app that isn't on the screen, and doesn't say so.
        lifecycle.currentStateFlow.first { it.isAtLeast(Lifecycle.State.RESUMED) }
        if (bytes != null && chat.phone.open(path.fileName, bytes)) close() else state = FileState.Unreadable
    }
    FileScreen(
        name = path.fileName,
        folder = path.folder,
        state = state,
        onShare = {
            (state as? FileState.Words)?.let { chat.share(path.fileName, it.text) }
        },
        onBack = close,
        line = opened.number,
        asleep = asleep ?: path.folder,
        content = content,
    )
}

@Composable
private fun PhotoPage(
    photos: List<Block.Picture>,
    first: Int,
    owner: Any,
    chat: OpenedChat,
    close: () -> Unit,
) {
    val kept = chat.pictures
    val pictures = remember(owner, kept) { kept.of(owner) }
    PhotoScreen(photos, first, pictures, chat::save, chat::share, close, onShown = { chat.shownPhoto = it })
}

/** A picture of the workspace, which may sleep. */
@Composable
private fun FilePhotoPage(
    path: String,
    chat: OpenedChat,
    close: () -> Unit,
    asleep: String?,
    content: @Composable () -> Unit,
) {
    val state by rememberFile(path, chat)
    if (state == FileState.Asleep) {
        FileScreen(path.fileName, path.folder, state, {}, close, asleep = asleep ?: path.folder, content = content)
    } else {
        // A file is read each time it is opened, because it may have changed.
        val opening = remember(path, chat) { Any() }
        PhotoPage(listOf(Block.Picture(path, path.fileName)), 0, opening, chat, close)
    }
}

@Composable
private fun rememberFile(
    path: String,
    chat: OpenedChat,
): MutableState<FileState> =
    rememberCollected(FileState.Loading, chat, path, { it is FileState.Words }) { chat.sources.file(path) }

/** What [flow] gives while the app is on the screen. */
@Composable
private fun <T> rememberCollected(
    first: T,
    chat: OpenedChat,
    id: String,
    /** Stays on the screen when it can't be read once more. */
    isContent: (T) -> Boolean,
    active: Boolean = true,
    flow: () -> Flow<T>,
): MutableState<T> {
    val state = remember(chat, id) { mutableStateOf(first) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(chat, chat.sources, id, lifecycle, active) {
        if (!active) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            // It was read before the person left the app.
            var isKept = isContent(state.value)
            flow().collect {
                isKept = isKept && !isContent(it)
                if (!isKept) state.value = it
            }
        }
    }
    return state
}

private val String.fileName: String get() = trimEnd('/').substringAfterLast('/')
private val String.folder: String get() = substringBeforeLast('/', "").trim('/')

/** Other apps know a picture by the end of its name. */
internal fun Block.Picture.fileName(bytes: ByteArray): String {
    val name =
        when {
            address.startsWith("data:") -> description

            // There a name is written with percent signs.
            else -> address.toHttpUrlOrNull()?.pathSegments?.lastOrNull { it.isNotEmpty() } ?: address
        }.fileName
    if (isPicture(name)) return name
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    val ending = MimeTypeMap.getSingleton().getExtensionFromMimeType(bounds.outMimeType) ?: "png"
    return "${name.filter { it.isLetterOrDigit() || it in " _-" }.take(LONGEST_NAME).ifBlank { "Zeros" }}.$ending"
}

/** "10:06", in the way the phone writes a time. */
@Composable
private fun timeOfDay(at: Long): String {
    val context: Context = LocalContext.current
    return remember(at, context) { DateFormat.getTimeFormat(context).format(Date(at)) }
}

private const val LONGEST_NAME = 60
