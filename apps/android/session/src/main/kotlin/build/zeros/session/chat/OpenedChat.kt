package build.zeros.session.chat

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Target
import build.zeros.core.markdown.isPicture
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Said
import build.zeros.session.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Where a chat gets everything from that isn't here yet. */
public interface ChatSources {
    /**
     * False if they couldn't be loaded. Then it comes again when the person asks for it or scrolls up once more.
     */
    public suspend fun loadOlder(): Boolean

    /** Reads the chat once more. */
    public suspend fun refresh()

    /**
     * Everything in the file at [address], which is on the web or a path of the workspace. Null if there is none, or
     * if the workspace sleeps: a picture never wakes it.
     */
    public suspend fun bytes(address: String): ByteArray?

    /** The words in the file at [path] of the workspace, and again whenever more is known of it. */
    public fun file(path: String): Flow<FileState>

    /** What a task printed, again and again while it runs. */
    public fun output(task: String): Flow<TaskOutput>

    /** Comes back when the task stopped, or when it can't be stopped. */
    public suspend fun stop(task: String)
}

/** What the rest of the app does for a chat. */
public interface ChatRequests {
    /** Puts a message back into the field, to send it again in other words. */
    public fun change(asked: Asked)

    /** Starts a chat beside this one that knows everything up to this answer. */
    public fun branch(said: Said)

    /** Shows the app in the Play Store. */
    public fun updateApp()

    public fun goHome()
}

/** A chat on the screen: what the person opened in it, and what everything in it can do. */
@Stable
public class OpenedChat internal constructor(
    internal val id: String,
    internal val sources: ChatSources,
    private val requests: ChatRequests,
    internal val phone: Phone,
    internal val stack: OpenedStack,
    internal val clock: () -> Long,
    private val scope: CoroutineScope,
) : ChatActions,
    ChatRequests by requests {
    /** What is known of the chat. */
    public var state: ChatContentState by mutableStateOf(ChatContentState.Loading)

    /** The same with what only the screen knows. */
    internal val shown: ChatContentState
        get() {
            val state = state as? ChatContentState.Messages ?: return state
            return state.copy(isMissingOlder = state.hasOlder && isMissingOlder)
        }

    internal val held = HeldMessage()
    internal val pictures = KeptPictures(sources) { page?.thumbnail(it) }

    internal val page: ChatPage? get() = (state as? ChatContentState.Messages)?.chat?.page

    /** The messages before these couldn't be loaded. */
    internal var isMissingOlder: Boolean by mutableStateOf(false)
        private set

    internal var goal: Goal? by mutableStateOf(null)
        private set

    /** Something short to say about what was just tried. */
    internal var notice: ChatNotice? by mutableStateOf(null)

    /** The tasks that were told to stop and haven't yet. */
    internal var stopping: Set<String> by mutableStateOf(emptySet())
        private set

    /** Shows this message of the chat, also one that isn't on the phone yet. Nothing happens if it is gone. */
    public fun goTo(messageId: String) {
        // What failed before says nothing about now.
        isMissingOlder = false
        goal = Goal(messageId)
    }

    override fun loadOlder() {
        isMissingOlder = false
        scope.launch { isMissingOlder = !sources.loadOlder() }
    }

    override fun tryAgain() {
        scope.launch { sources.refresh() }
    }

    override fun openGroup(id: String): Unit = open(Opened.Kind.Steps, id)

    override fun openPlan(id: String): Unit = open(Opened.Kind.Plan, id)

    override fun showDetails(turn: String): Unit = open(Opened.Kind.Details, turn)

    override fun open(
        asked: Asked,
        attachment: Attachment,
    ) {
        if (attachment.kind == Attachment.Kind.Image) {
            open(Opened.Kind.Photos, asked.id, asked.pictures().indexOf(attachment.asPicture()))
        } else {
            attachment.path?.let(::openFile)
        }
    }

    override fun copy(text: String) {
        scope.launch { if (!phone.copy(text)) say(R.string.chat_text_too_long_to_copy) }
    }

    override fun share(text: String) {
        scope.launch { phone.share(text) }
    }

    internal fun share(photo: Block.Picture) {
        scope.launch { sources.bytesOf(photo.address)?.let { phone.share(photo.fileName(it), it) } }
    }

    /** Goes on when the person leaves the photo, or turns the phone. */
    internal fun save(photo: Block.Picture) {
        scope.launch {
            withContext(NonCancellable) {
                val bytes = sources.bytesOf(photo.address)
                val isSaved = bytes != null && phone.save(photo.fileName(bytes), bytes)
                say(if (isSaved) R.string.chat_text_saved else R.string.chat_text_not_saved)
            }
        }
    }

    internal fun say(
        @StringRes text: Int,
    ) {
        notice = ChatNotice(text)
    }

    internal fun open(
        kind: Opened.Kind,
        id: String,
        number: Int = 0,
    ): Unit = stack.open(Opened(kind, id, maxOf(number, 0)))

    /** Follows a link in the words of an agent. */
    internal fun follow(target: Target) {
        when (target) {
            is Target.Web -> phone.open(target.address)
            is Target.File -> openFile(target.path, target.line ?: 0)
        }
    }

    internal fun openFile(
        path: String,
        line: Int = 0,
    ): Unit = open(if (isPicture(path)) Opened.Kind.Photo else Opened.Kind.File, path, line)

    internal fun stop(task: String) {
        if (task in stopping) return
        stopping += task
        // It is said once and then holds, also when the person turns the phone.
        scope.launch {
            try {
                withContext(NonCancellable) { sources.stop(task) }
            } finally {
                stopping -= task
            }
        }
    }
}

/** Saying the same twice says it twice. */
internal class ChatNotice(
    @param:StringRes val text: Int,
)

/** What was opened stays open when the phone turns, and when Android closed the app in the meantime. */
@Composable
public fun rememberOpenedChat(
    chatId: String,
    sources: ChatSources,
    requests: ChatRequests,
    clock: () -> Long = System::currentTimeMillis,
): OpenedChat {
    val stack = rememberSaveable(chatId, saver = OpenedStack.Saver) { OpenedStack() }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val clipboard = LocalClipboard.current
    val phone = remember(context, clipboard) { Phone(context, clipboard) }
    return remember(chatId, stack, sources, requests, phone, clock, scope) {
        OpenedChat(chatId, sources, requests, phone, stack, clock, scope)
    }
}
