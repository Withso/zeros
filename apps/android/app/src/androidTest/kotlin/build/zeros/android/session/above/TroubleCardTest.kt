package build.zeros.android.session.above

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.trouble.LostWork
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.Trouble.Action
import build.zeros.session.above.AboveChoice
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.TroubleCard
import build.zeros.session.above.TroubleNames
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime

/** Every trouble as its drawing shows it, under the number it has there, and those that have no drawing. */
@RunWith(AndroidJUnit4::class)
class TroubleCardTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose, SessionSamples.broken) }
    private val pressed = mutableListOf<Action>()

    @Before
    fun open() = stage.open()

    private fun show(
        trouble: Trouble,
        names: TroubleNames = TroubleNames(),
        more: List<AboveChoice> = emptyList(),
        isNew: Boolean = false,
    ) {
        pressed.clear()
        val menu = AboveMenu()
        stage.show(isNew, menu) {
            TroubleCard(trouble, { pressed += it }, names = names, more = more, menu = menu, clock = { NOW })
        }
    }

    /** Shows the card, checks its [words] and presses its one button. */
    private fun frame(
        name: String,
        trouble: Trouble,
        vararg words: String,
        button: Pair<String, Action>? = null,
        names: TroubleNames = TroubleNames(),
        more: List<AboveChoice> = emptyList(),
    ) {
        show(trouble, names, more)
        for (word in words) compose.onNodeWithText(word).assertIsDisplayed()
        stage.screenshot("session-$name")
        val buttons = listOfNotNull(button).size + more.take(1).size + if (trouble is Trouble.ToolSignIn) 1 else 0
        stage.buttons().assertCountEquals(buttons)
        if (button == null) return
        stage.press(button.first)
        assertEquals(listOf(button.second), pressed)
    }

    @Test
    fun theTurnFailed() {
        val trouble = Trouble.StoppedWorking("u7", null, listOf(Action.TryAgain))
        frame("116-failed", trouble, "The agent stopped", "Something went wrong", button = AGAIN)
    }

    @Test
    fun usageLimitReached() {
        val limit = Trouble.UsageLimit("u7", null, listOf(Action.Continue))
        frame("117-limit", limit, "Usage limit reached", button = CONTINUE)

        val timed = limit.copy(until = Instant.parse("2026-12-26T10:30:00Z"))
        frame("117-limit-time", timed, "Usage limit reached", "Works again at 4:00 PM", button = CONTINUE)
        show(limit.copy(until = Instant.parse("2026-12-28T10:30:00Z")))
        compose.onNodeWithText("Works again Monday 4:00 PM").assertIsDisplayed()
        show(limit.copy(until = Instant.parse("2027-01-02T10:30:00Z")))
        compose.onNodeWithText("Works again Jan 2, 4:00 PM").assertIsDisplayed()
        show(limit.copy(until = Instant.parse("2026-12-26T09:00:00Z")))
        compose.onNodeWithText("Works again", substring = true).assertDoesNotExist()
        show(limit.copy(actions = listOf(Action.TryAgain)))
        stage.press("Try again")
        assertEquals(listOf(Action.TryAgain), pressed)
    }

    @Test
    fun theAgentIsSignedOut() {
        val own = Trouble.SignedOut("u7", CLAUDE, Trouble.Login.Own, false, emptyList())
        val note = "Sign in again in Zeros on your Mac"
        frame("119-signed-out", own, "Claude Code is signed out", note)
        val back = own.copy(actions = listOf(Action.TryAgain))
        frame("119-signed-in-again", back, "Claude Code is signed out", note, button = AGAIN)

        show(own.copy(agent = ServerValue.Known(AgentId.Codex), login = null))
        compose.onNodeWithText("Codex is signed out").assertIsDisplayed()
        compose.onNodeWithText(note).assertDoesNotExist()
        show(own.copy(agent = ServerValue.Unknown("grok")))
        compose.onNodeWithText("The agent is signed out").assertIsDisplayed()
        val verify = own.copy(agent = ServerValue.Known(AgentId.Cursor), needsVerification = true)
        frame("119-verify", verify, "Cursor needs a verification", "Complete it with the provider")
    }

    @Test
    fun theModelIsNotAvailable() {
        val trouble = Trouble.ModelUnavailable("u7", "claude-opus-5-6", listOf(Action.ChooseModel))
        val button = "Choose a model" to Action.ChooseModel
        frame(
            "120-model",
            trouble,
            "Opus 5.6 isn’t available",
            button = button,
            names = TroubleNames(model = "Opus 5.6"),
        )
        frame("120-model-unknown", trouble, "This model isn’t available", button = button)
    }

    @Test
    fun theChatIsTooLong() {
        val trouble = Trouble.TooLong("u7", true, listOf(Action.Compact))
        frame("121", trouble, "This chat is too long", button = "Compact" to Action.Compact)
        val refused = Trouble.TooLong("u7", false, listOf(Action.NewChat))
        frame("121-too-long-shared", refused, "This chat is too long", button = "New chat" to Action.NewChat)
    }

    @Test
    fun theAnswerWasCutOff() {
        val trouble = Trouble.CutOff("u7", listOf(Action.Continue))
        frame("122-cut-off", trouble, "The answer was cut off", button = CONTINUE)
    }

    @Test
    fun theWorkspaceFellAsleep() {
        val trouble = Trouble.FellAsleep("u7", listOf(Action.Continue))
        frame("123-asleep", trouble, "The workspace fell asleep", button = CONTINUE)
    }

    @Test
    fun theWorkspaceStoppedAnswering() {
        val trouble = Trouble.StoppedAnswering("u7", listOf(Action.Continue))
        frame("124-silent", trouble, "The workspace stopped answering", button = CONTINUE)
    }

    @Test
    fun theWorkspaceDidNotStart() {
        val title = "The workspace didn’t start"
        val waits = TroubleNames(message = TASK)
        var edited = 0
        val more = listOf(AboveChoice("Edit") { edited++ }, AboveChoice("Delete", isDanger = true) {})
        val trouble = Trouble.DidNotStart(true, "u7", listOf(Action.TryAgain))
        frame("125-not-started", trouble, TASK, title, button = AGAIN, names = waits, more = more)
        stage.icon("More").performClick()
        compose.onNodeWithText("Delete").assertIsDisplayed()
        stage.screenshot("session-125-not-started-more")
        stage.press("Edit")
        assertEquals(1, edited)
        compose.onNodeWithText("Delete").assertDoesNotExist()

        val empty = Trouble.DidNotStart(true, null, listOf(Action.Recover))
        frame("125-not-started-no-message", empty, title, button = "Try again" to Action.Recover)
        show(empty.copy(actions = listOf(Action.Start)))
        stage.press("Try again")
        assertEquals(listOf(Action.Start), pressed)
        val lost = Trouble.DidNotStart(false, null, emptyList())
        frame("125-not-started-ever", lost, title, "Create a new one")
        show(lost, waits)
        compose.onNodeWithText("The workspace didn’t start. Create a new one.").assertIsDisplayed()
    }

    @Test
    fun aToolNeedsYouToSignIn() {
        val actions = listOf(Action.SignIn, Action.Dismiss)
        val trouble = Trouble.ToolSignIn("server-1", "Linear", false, "tool:server-1", actions)
        val button = "Sign in" to Action.SignIn
        frame("126-tool", trouble, "Linear needs you to sign in", button = button)
        compose.onNodeWithContentDescription("Close").performClick()
        assertEquals(actions, pressed)

        val waits = trouble.copy(tool = null, isWaiting = true)
        frame("126-tool-waits", waits, "A tool needs you to sign in", "The agent waits for it", button = button)
        show(trouble.copy(tool = "The tools of a very long organization name"))
        compose.onNodeWithText("The tools of a very long… needs you to sign in").assertIsDisplayed()
    }

    @Test
    fun workWasLost() {
        val gone = Trouble.WorkLost(NOTHING, Instant.parse("2026-12-24T12:50:00Z"), "lost", listOf(Action.Dismiss))
        val button = "Got it" to Action.Dismiss
        val words =
            "The workspace was rebuilt. Work that was not pushed before Dec 24, 6:20 PM is gone. The chat is complete."
        frame("128-lost", gone, "Some work was lost", words, button = button)
        show(gone.copy(stoppedAt = null))
        compose
            .onNodeWithText(
                "The workspace was rebuilt. Work that was never pushed is gone. The chat is complete.",
            ).assertIsDisplayed()

        val backup = gone.copy(restored = ServerValue.Known(LostWork.Restored.Earlier))
        val earlier = "This workspace came back from an earlier backup. What was not pushed after "
        val end = " is gone. The chat is complete."
        frame("128-lost-backup", backup, "Some work was lost", "${earlier}Dec 24, 6:20 PM$end", button = button)
        show(backup.copy(stoppedAt = null))
        compose.onNodeWithText("${earlier}it$end").assertIsDisplayed()
    }

    @Test
    fun nobodyCanStartTheAgent() {
        val trouble = Trouble.SignedOut("u7", CLAUDE, Trouble.Login.Creators, false, emptyList())
        val names = TroubleNames(message = TASK, creator = "Maya")
        val more = listOf(AboveChoice("Edit") {})
        frame("148-creator", trouble, TASK, "Maya has to connect Claude Code", names = names, more = more)
        frame("148-creator-no-message", trouble, "The creator has to connect Claude Code")
        val missing = Trouble.CreatorMissing("u7", emptyList())
        frame("148-no-creator", missing, TASK, "An admin has to choose a new creator", names = names, more = more)
        show(missing.copy(actions = listOf(Action.TryAgain)))
        stage.press("Try again")
        assertEquals(listOf(Action.TryAgain), pressed)
    }

    @Test
    fun theKindsWithoutADrawing() {
        val notDelivered = Trouble.NotDelivered("u7", listOf(Action.TryAgain))
        frame("trouble-not-delivered", notDelivered, "Your message wasn’t delivered", button = AGAIN)
        val lost = Trouble.ChatLost("u7", listOf(Action.NewChat))
        val button = "New chat" to Action.NewChat
        frame("trouble-chat-lost", lost, "The agent lost this chat", "Go on in a new one", button = button)
    }

    @Test
    fun cloudThatIsOffHasNoCard() {
        show(Trouble.CloudIsOff)
        stage.buttons().assertCountEquals(0)
        compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.PaneTitle)).assertDoesNotExist()
    }

    @Test
    fun longWordsOfTheServerUnfold() {
        val words = "The provider could not be reached or is temporarily unavailable. ".repeat(12).trim()
        show(Trouble.StoppedWorking("u7", words, listOf(Action.TryAgain)))
        stage.screenshot("session-116-failed-long")
        val note = compose.onNodeWithText(words)
        val folded = note.fetchSemanticsNode().size.height
        note.performClick()
        stage.screenshot("session-116-failed-unfolded")
        assertTrue(note.fetchSemanticsNode().size.height > folded * 2)
        compose.onNodeWithText("Try again").assertIsDisplayed()
        assertEquals(emptyList<Action>(), pressed)
    }

    @Test
    fun aCardThatJustCameTakesNoTap() {
        var trouble by mutableStateOf<Trouble>(Trouble.CutOff("u7", listOf(Action.Continue)))
        stage.show(isNew = true) { TroubleCard(trouble, { pressed += it }) }
        stage.press("Continue")
        assertEquals(emptyList<Action>(), pressed)
        stage.letStand()
        stage.press("Continue")
        assertEquals(listOf(Action.Continue), pressed)

        trouble = Trouble.StoppedWorking("u8", null, listOf(Action.TryAgain))
        stage.press("Try again")
        assertEquals("another card counts as new", listOf(Action.Continue), pressed)
        stage.letStand()
        stage.press("Try again")
        assertEquals(listOf(Action.Continue, Action.TryAgain), pressed)
    }

    /** Nothing that is always the same is cut, and every button is large enough for a finger. */
    @Test
    fun largeType() {
        stage.fontScale = 2f
        val silent = Trouble.StoppedAnswering("u7", listOf(Action.Continue))
        frame("124-silent-large", silent, "The workspace stopped answering", button = CONTINUE)
        val tool = Trouble.ToolSignIn("s", "Linear", true, "tool", listOf(Action.SignIn, Action.Dismiss))
        frame("126-tool-large", tool, "Linear needs you to sign in", button = "Sign in" to Action.SignIn)
        val close = compose.onNodeWithContentDescription("Close").fetchSemanticsNode()
        with(close.layoutInfo.density) {
            assertTrue(close.touchBoundsInRoot.width.toDp() >= 48.dp)
            assertTrue(close.touchBoundsInRoot.height.toDp() >= 48.dp)
        }
        val gone = Trouble.WorkLost(NOTHING, NOW.toInstant(), "lost", listOf(Action.Dismiss))
        frame("128-lost-large", gone, "Some work was lost", button = "Got it" to Action.Dismiss)
        compose.onAllNodesWithContentDescription("Close").assertCountEquals(0)
    }

    private companion object {
        val NOW: ZonedDateTime = ZonedDateTime.of(2026, 12, 26, 15, 30, 0, 0, ZoneId.of("Asia/Kolkata"))
        val CLAUDE = ServerValue.Known(AgentId.Claude)
        val NOTHING = ServerValue.Known(LostWork.Restored.Nothing)
        val AGAIN = "Try again" to Action.TryAgain
        val CONTINUE = "Continue" to Action.Continue
        const val TASK = "Run the parity tests again and fix what fails"
    }
}
