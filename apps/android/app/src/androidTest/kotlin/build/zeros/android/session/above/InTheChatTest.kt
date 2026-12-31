package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.session.SessionSamples
import build.zeros.android.session.chat.ChatSamples.NOW
import build.zeros.android.session.chat.ChatSamples.asked
import build.zeros.android.session.chat.ChatSamples.end
import build.zeros.android.session.chat.ChatSamples.group
import build.zeros.android.session.chat.ChatSamples.messages
import build.zeros.android.session.chat.ChatSamples.said
import build.zeros.android.session.chat.ChatSamples.turning
import build.zeros.android.session.chat.ChatSamples.working
import build.zeros.android.session.chat.EmptyWorkspace
import build.zeros.android.session.chat.FakeChat
import build.zeros.android.useAppWindow
import build.zeros.composer.StopLook
import build.zeros.core.asks.Answered
import build.zeros.core.trouble.Stopped
import build.zeros.core.turns.Activity
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Decided
import build.zeros.core.turns.Now
import build.zeros.core.turns.StoppedTurn
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Working
import build.zeros.design.ZerosTheme
import build.zeros.session.SessionFrame
import build.zeros.session.SessionMark
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.rememberOpenedChat
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** What the chat itself says about questions, plans, a Stop and a lost connection, under the number of the drawing. */
@RunWith(AndroidJUnit4::class)
class InTheChatTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private var state by mutableStateOf<ChatContentState>(ChatContentState.Loading)
    private var mark by mutableStateOf<SessionMark?>(null)

    @Composable
    private fun Session() {
        val opened = rememberOpenedChat("chat", EmptyWorkspace, requests = FakeChat(), clock = { NOW })
        opened.state = state
        ChatScreens(opened, "Working rows", asleep = {}) {
            SessionFrame(
                title = SessionSamples.title.copy(mark = mark),
                onBack = {},
                onSessions = {},
                onMore = {},
                isCovered = false,
                field = { SessionSamples.Field(stop()) },
            ) { padding -> ChatMessages(opened, padding) }
        }
    }

    private fun stop(): StopLook? {
        val last =
            (state as? ChatContentState.Messages)
                ?.chat
                ?.page
                ?.items
                ?.lastOrNull() as? Working
        return when {
            last == null -> null
            last.now == Now.Stopping -> StopLook.Stopping
            else -> StopLook.Ready
        }
    }

    private fun show(
        vararg items: ChatItem,
        mark: SessionMark? = null,
    ) {
        state = messages(*items)
        this.mark = mark
        if (isOpen) return
        isOpen = true
        compose.useAppWindow()
        compose.setContent { ZerosTheme { OnPhone { Session() } } }
    }

    private var isOpen = false

    private fun save(
        name: String,
        vararg words: String,
    ) {
        compose.waitForIdle()
        val screen = compose.onAllNodes(isRoot()).onFirst()
        Screenshots.save(screen.captureToImage().asAndroidBitmap(), "session-$name")
        for (word in words) compose.onNodeWithText(word).assertIsDisplayed()
    }

    private fun plan(
        title: String,
        outcome: Answered.Outcome,
        text: String = "# $title\n\n1. Look",
    ) = Decided(title, Answered.PlanReview(outcome, title, text))

    @Test
    fun decidedPlans() {
        show(
            asked("plan the run stream change before touching code"),
            group(Activity.Explored to 6),
            plan("Working rows use the run stream", Answered.Outcome.No),
            asked("leave the gallery out, and add the archived rows"),
            group(Activity.Explored to 2),
            plan("Working rows and archived rows", Answered.Outcome.Yes, PLAN),
            turning(Turning.Change.ToMode(Turning.Mode.FullAccess)),
            working(Now.Thinking, seconds = 6),
            mark = SessionMark.Working,
        )
        save("061", "Plan rejected", "Plan approved")
        compose.onNodeWithText("Switched to Full access").assertDoesNotExist()
        compose.onNodeWithText("Plan approved").performClick()
        save("061-open", "Plan", "Change two lines")
        compose.onNodeWithText("Approve").assertDoesNotExist()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Plan rejected").assertIsDisplayed()
    }

    @Test
    fun answeredQuestions() {
        fun item(
            question: String,
            answer: String,
        ) = Answered.Questions.Item(question, answer, isSecret = false)
        val answers =
            listOf(
                item("Which loader should a working row show?", "Run stream"),
                item("What about people who turned off motion?", "The mark rests"),
            )
        val last = said("Done, without the push that you denied. The branch waits for you.")
        show(
            FIRST,
            group(Activity.Explored to 4),
            said("Both loaders exist on iOS. Two choices are yours."),
            Decided("answers", Answered.Questions(Answered.Outcome.Yes, answers)),
            group(Activity.Edited to 1, Activity.Ran to 2),
            last,
            end(last),
        )
        save("067", "Run stream", "The mark rests")
    }

    @Test
    fun theAgentStops() {
        show(FIRST, *LOOKED, working(Now.Stopping), mark = SessionMark.Working)
        save("101", "Stopping…")
        val edited = group(Activity.Edited to 2, Activity.Ran to 1)
        show(FIRST, *LOOKED, edited, StoppedTurn("one", Stopped.Here))
        save("102", "Stopped by you")
        show(FIRST, *LOOKED, edited, StoppedTurn("one", Stopped.Elsewhere))
        save("104", "Stopped on another device")
        show(FIRST, *LOOKED, edited, StoppedTurn("one", Stopped.Unknown))
        save("102-unknown", "Stopped")
    }

    @Test
    fun theAgentReconnects() {
        show(FIRST, *LOOKED, working(Now.Reconnecting, seconds = 6))
        save("149", "Reconnecting the agent…", "6s")
    }

    private companion object {
        val FIRST = asked("use run stream for the working rows, and match the desktop easing")
        val LOOKED =
            arrayOf(
                group(Activity.Explored to 2),
                said("I’ll switch the rows and take the easing from the desktop source.", isAnswer = false),
            )
        const val PLAN = "# Working rows and archived rows\n\nChange two lines\n\n1. The rows at work\n2. The rest"
    }
}
