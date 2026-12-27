package build.zeros.android.session

import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import build.zeros.android.session.chat.ChatSamples
import build.zeros.android.session.chat.ChatSamples.EXPLORED_4
import build.zeros.android.session.chat.ChatSamples.RUNNING
import build.zeros.android.session.chat.ChatSamples.asked
import build.zeros.android.session.chat.ChatSamples.dots
import build.zeros.android.session.chat.ChatSamples.group
import build.zeros.android.session.chat.ChatSamples.messages
import build.zeros.android.session.chat.ChatSamples.paragraph
import build.zeros.android.session.chat.ChatSamples.said
import build.zeros.android.session.chat.ChatSamples.step
import build.zeros.android.session.chat.ChatSamples.working
import build.zeros.android.session.chat.EmptyWorkspace
import build.zeros.android.session.chat.FakeChat
import build.zeros.android.session.composer.ComposerSamples
import build.zeros.android.session.composer.RecordedActions
import build.zeros.composer.ComposerHint
import build.zeros.composer.ComposerLook
import build.zeros.composer.ComposerState
import build.zeros.composer.SendLook
import build.zeros.composer.StopLook
import build.zeros.composer.field.ComposerField
import build.zeros.composer.voice.Dictation
import build.zeros.core.composer.Words
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.core.turns.Activity
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Now
import build.zeros.core.turns.Step
import build.zeros.session.SessionMark
import build.zeros.session.SessionTitle
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.rememberOpenedChat

/** The session that every frame of the design shows, for the parts that a test is not about. They are the app's own. */
internal object SessionSamples {
    val title = SessionTitle("iOS native redesign", "zeros · Working rows")

    /** What stands around a card. An agent works or waits as long as there is a [mark]. */
    class Scene(
        val chat: ChatContentState,
        val mark: SessionMark? = null,
        /** The agent may only plan, and its plan waits. */
        val isPlan: Boolean = false,
    ) {
        constructor(mark: SessionMark?, vararg items: ChatItem, isPlan: Boolean = false) :
            this(messages(*items), mark, isPlan)

        // An agent that wrote a plan has ended.
        val stop = StopLook.Ready.takeIf { mark != null && !isPlan }
    }

    private val LOOKED =
        arrayOf(
            RUNNING,
            group(Activity.Explored to 2),
            said("I’ll switch the rows and take the easing from the desktop source.", isAnswer = false),
        )
    private val MERGE =
        arrayOf(
            asked("merge it when both dry runs pass"),
            group(Activity.Ran to 2),
            said(
                "Both dry runs pass.",
                paragraph(
                    Span("Both dry runs pass. "),
                    Span("#1598", target = Target.Web("https://github.com/acme/app/pull/1598")),
                    Span(" is ready and locked to its current head."),
                ),
                isAnswer = false,
            ),
        )

    val finished = Scene(null, *ChatSamples.FINISHED.toTypedArray())
    val asking =
        Scene(
            SessionMark.NeedsYou,
            RUNNING,
            EXPLORED_4,
            said("Both loaders exist on iOS. Before I change every row, one choice is yours.", isAnswer = false),
        )
    val merging = Scene(SessionMark.NeedsYou, *MERGE)
    val writing =
        Scene(
            SessionMark.NeedsYou,
            asked("write the open points into Linear"),
            group(Activity.Used to 1),
            said("Linear needs a few details from you first.", isAnswer = false),
        )
    val planning =
        Scene(
            SessionMark.NeedsYou,
            asked("plan the run stream change before touching code"),
            group(Activity.Explored to 6),
            said(
                "The plan",
                Block.Heading(2, listOf(Span("Working rows use the run stream"))),
                dots(
                    listOf(
                        Span("Use the run stream for working rows in "),
                        Span("ActivityLead.swift", target = Target.File("ActivityLead.swift")),
                    ),
                    listOf(Span("Match the easing of the desktop")),
                    listOf(Span("Make the snapshots again")),
                    listOf(Span("Update the design gallery and its test")),
                    first = 1,
                ),
                paragraph(Span("Not touched: the start animation and pull to refresh.")),
                isAnswer = false,
            ),
            isPlan = true,
        )
    val running =
        Scene(
            SessionMark.Working,
            *LOOKED,
            working(Now.Doing(step(Step.Kind.Tool, title = "Running the iOS tests")), 134, "group"),
        )
    val broken = Scene(null, *LOOKED, group(Activity.Edited to 2))

    /** What stands below a title with this [mark]. */
    fun behind(mark: SessionMark?): Scene =
        when (mark) {
            SessionMark.Working -> running
            SessionMark.NeedsYou -> asking
            null -> finished
        }

    /** In a [padding] as a SessionFrame gives it. */
    @Composable
    fun Chat(
        padding: PaddingValues,
        scene: Scene = finished,
    ) {
        val requests = remember { FakeChat() }
        val opened = rememberOpenedChat("chat", EmptyWorkspace, requests, clock = { ChatSamples.NOW })
        opened.state = scene.chat
        ChatMessages(opened, padding)
    }

    /** At rest, or with the cursor behind [words]. */
    @Composable
    fun Field(
        stop: StopLook? = null,
        words: String? = null,
        isChanging: Boolean = false,
        isSentAgain: Boolean = false,
        hint: ComposerHint = ComposerHint.FollowUp,
        isPlan: Boolean = false,
        isFull: Boolean = false,
    ) {
        val scope = rememberCoroutineScope()
        val dictation = remember { Dictation(ComposerSamples.silence, scope) {} }
        val state = remember(words) { ComposerState(Words(words.orEmpty())) }
        SideEffect { if (words != null && !state.isFocused) state.write() }
        ComposerField(
            ComposerLook(
                agent =
                    with(
                        ComposerSamples,
                    ) { if (isPlan) agent.copy(choice = options.withPlan(choice, true)) else agent },
                hint = hint,
                stop = stop,
                send = if (words.isNullOrBlank() || isFull) SendLook.Off else SendLook.On,
                isChanging = isChanging,
                isSentAgain = isSentAgain,
            ),
            state,
            remember { RecordedActions() },
            dictation,
        )
    }
}
