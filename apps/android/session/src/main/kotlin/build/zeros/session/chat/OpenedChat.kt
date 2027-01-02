package build.zeros.session.chat

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import build.zeros.core.composer.TileContent
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Target
import build.zeros.core.markdown.isPicture
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Said
import build.zeros.session.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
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

    /** A member photo, only from its exact HTTPS address. */
    public suspend fun portrait(address: String): ByteArray? = null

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

    public fun quote(
        messageId: String,
        words: String,
    )

    /** Starts a chat beside this one that knows everything up to this answer. */
    public fun branch(said: Said)

    /** Shows the app in the Play Store. */
    public fun updateApp()

    public fun goHome()

    public fun openChat(tile: TileContent.Chat): Unit = Unit

    public fun openReview(url: String): Boolean = false
}

/** A chat on the screen: what the person opened in it, and what everything in it can do. */
@Stable
public class OpenedChat internal constructor(
    internal val id: String,
    sources: ChatSources,
    private var requests: ChatRequests,
    internal val phone: Phone,
    internal val stack: OpenedStack,
    internal val clock: () -> Long,
    private val scope: CoroutineScope,
) : ChatActions {
    /** Others when the connection, the agent or a repository is another one. What the person opened stays open. */
    internal var sources: ChatSources by mutableStateOf(sources)
        private set

    /** What is known of the chat. */
    public var state: ChatContentState by mutableStateOf(ChatContentState.Loading)

    /**
     * The messages that were sent and that [state] doesn't have yet. The page of a new chat goes away at once, and
     * [state] comes one picture later.
     */
    internal var beginning: () -> ChatContentState.Messages? = { null }

    /** The same with what only the screen knows. */
    internal val shown: ChatContentState
        get() {
            val state = state.let { if (it == ChatContentState.Empty) beginning() ?: it else it }
            if (state !is ChatContentState.Messages) return state
            return state.copy(isMissingOlder = state.hasOlder && isMissingOlder)
        }

    internal var reading: ReadingPlace? by mutableStateOf(null)
    internal var showsWork by mutableStateOf(false)

    internal val held = HeldMessage()
    private val drawn = DrawnPictures(scope)

    /** Other sources may have what these didn't. */
    internal val pictures by derivedStateOf { KeptPictures(this.sources, drawn) { page?.thumbnail(it) } }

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

    internal fun use(
        sources: ChatSources,
        requests: ChatRequests,
    ) {
        this.sources = sources
        this.requests = requests
    }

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

    override fun change(asked: Asked) {
        val current = state as? ChatContentState.Messages ?: return
        if (current.canChange && asked.canGoAgain && asked.author == null &&
            current.chat.page.asked(asked.id) == asked
        ) {
            requests.change(asked.original ?: asked)
        }
    }

    override fun quote(
        messageId: String,
        words: String,
    ): Unit = requests.quote(messageId, words)

    override fun branch(said: Said): Unit = requests.branch(said)

    override fun updateApp(): Unit = requests.updateApp()

    override fun openReview(url: String): Boolean = requests.openReview(url)

    override fun openWeb(url: String) {
        if (!openReview(url)) phone.open(url)
    }

    override fun goHome(): Unit = requests.goHome()

    override fun openGroup(id: String): Unit = open(Opened.Kind.Steps, id)

    override fun openPlan(id: String): Unit = open(Opened.Kind.Plan, id)

    override fun showDetails(turn: String): Unit = open(Opened.Kind.Details, turn)

    override fun open(
        asked: Asked,
        attachment: Attachment,
    ) {
        val chat = attachment.chat
        if (chat != null) {
            requests.openChat(chat)
        } else if (attachment.kind == Attachment.Kind.Image) {
            open(Opened.Kind.Photos, asked.id, asked.pictures().indexOf(attachment.asPicture()))
        } else {
            attachment.path?.let(::openFile)
        }
    }

    override fun copy(text: String) {
        scope.launch { if (!phone.copy(text)) say(R.string.chat_text_too_long_to_copy) }
    }

    override fun share(text: String): Unit = shareOnce(text) { phone.share(text) }

    /** The one on the screen while photos are open. A swipe leads from one to the next. */
    internal var shownPhoto: Block.Picture? = null

    internal fun share(photo: Block.Picture) {
        val page = stack.page
        shareOnce(photo) {
            val bytes = sources.bytesOf(photo.address)
            // It may take a while, and then the person can be somewhere else.
            if (stack.page != page || shownPhoto != photo) return@shareOnce true
            bytes != null && phone.share(photo.fileName(bytes), bytes)
        }
    }

    internal fun share(
        name: String,
        text: String,
    ): Unit = shareOnce(name) { phone.share(name, text.toByteArray()) }

    private var sharing: Job? = null
    private var shared: Any? = null

    /** Two quick taps open one share sheet. A tap on something [other] counts more than what is still on its way. */
    private fun shareOnce(
        other: Any,
        share: suspend () -> Boolean,
    ) {
        if (sharing?.isActive == true && shared == other) return
        sharing?.cancel()
        shared = other
        sharing =
            scope.launch {
                if (share()) delay(SECOND_TAP) else say(R.string.chat_text_not_shared)
            }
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
            is Target.Web -> openWeb(target.address)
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

private const val SECOND_TAP = 500L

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
    val opened =
        remember(chatId, stack, phone, clock, scope) {
            OpenedChat(chatId, sources, requests, phone, stack, clock, scope)
        }
    SideEffect { opened.use(sources, requests) }
    return opened
}
