package build.zeros.android.session.composer

import android.content.ClipData
import android.content.ClipDescription
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.assertAnswersInsideRoundCorners
import build.zeros.android.session.composer.ComposerSamples.Companion.PARITY
import build.zeros.android.session.composer.ComposerSamples.Companion.agent
import build.zeros.composer.AgentLook
import build.zeros.composer.ComposerHint
import build.zeros.composer.ComposerProblem
import build.zeros.composer.SendLook
import build.zeros.composer.voice.DictationProblem
import build.zeros.core.composer.OfferedAgents
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Composer 15, 21, 65 to 72 and 79 to 81: the menus, the chats to add, and why nobody listens. */
@RunWith(AndroidJUnit4::class)
class ComposerMenusTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val screen by lazy { ComposerScreen(rule) }

    @Before
    fun show() = screen.show()

    private fun tap(text: String) {
        // A row says its words itself, and so do the letters in it.
        rule.onAllNodesWithText(text, useUnmergedTree = true)[0].performClick()
        rule.waitForIdle()
    }

    private fun done() = screen.actions.done

    @Test
    fun thePlusMenu() {
        rule.onNodeWithContentDescription("Add photos or files").performClick()
        rule.waitForIdle()
        screen.save(15)
        tap("File from the repository")
        assertEquals("@", screen.state.words.words.text)
    }

    @Test
    fun chatsToAdd() {
        rule.onNodeWithContentDescription("Add photos or files").performClick()
        tap("Another chat")
        rule.onNodeWithText("Add 1 chat").assertIsNotEnabled()
        tap("Easing on the desktop")
        screen.save(21)
        tap("Onboarding copy")
        rule.assertAnswersInsideRoundCorners(rule.onNode(hasText("Onboarding copy") and isToggleable()))
        tap("Add 2 chats")
        assertEquals(listOf("add chats Easing on the desktop, Onboarding copy"), done())
    }

    @Test
    fun agentAndModel() {
        screen.write(
            "",
            screen.look.copy(hint = ComposerHint.NewChat, agent = agent.copy(keeps = null, isFast = false)),
        )
        tap("Opus 5.6")
        screen.save(65)
        tap("Effort")
        screen.save(66)
        tap("Max")
        tap("Opus 5.6")
        tap("Sonnet 5.6")
        assertEquals(
            listOf("choose claude claude-opus-5-6 max", "choose claude claude-sonnet-5-6 high"),
            done().filter { "choose" in it },
        )
        screen.look = screen.look.copy(agent = agent.copy(isFast = true))
        tap("Opus 5.6")
        screen.save(67)
        tap("Fast")
        assertEquals("fast false", done().last())
    }

    @Test
    fun fullAccessOrPlan() {
        screen.write()
        tap("Opus 5.6")
        tap("Full access")
        screen.save(68)
        tap("Reads and plans, changes nothing")
        assertEquals(listOf("load agents", "plan true"), done())
        val plan = agent.choice?.copy(permissionMode = "plan")
        screen.write("", screen.look.copy(agent = agent.copy(choice = plan)))
        rule.onNodeWithText("What should the agent plan?", useUnmergedTree = true).assertExists()
        screen.save(69)
    }

    @Test
    fun anotherAgent() {
        screen.write(PARITY, screen.look.copy(send = SendLook.On))
        tap("Opus 5.6")
        tap("Claude Code")
        screen.save(70)
        tap("Codex")
        assertEquals("choose codex gpt high", done().last())
        val options = ComposerSamples.options
        val missing = options.agents.map { if (it.id == "cursor") it.copy(available = false) else it }
        val offered = OfferedAgents.State(options.copy(agents = missing))
        screen.write(
            "",
            screen.look.copy(
                hint = ComposerHint.NewChat,
                send = SendLook.Off,
                agent = AgentLook(offered, agent.choice),
            ),
        )
        tap("Opus 5.6")
        tap("Claude Code")
        rule.onAllNodesWithText("Not set up", useUnmergedTree = true)[0].assertIsDisplayed()
        screen.save(71)
    }

    @Test
    fun modelsDontLoad() {
        val offered = OfferedAgents.State(hasFailed = true)
        screen.write("", screen.look.copy(agent = agent.copy(offered = offered)))
        rule.onNodeWithText("Opus 5.6").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("Couldn’t load models").assertIsDisplayed()
        screen.save(72)
        tap("Try again")
        // Opening the menu tries it, too.
        assertEquals(listOf("load agents", "load agents"), done())
        // The agent isn't grey, and what it opens says the same.
        tap("Claude Code")
        rule.onNodeWithText("Couldn’t load models").assertIsDisplayed()
        tap("Try again")
        assertEquals(3, done().size)
    }

    @Test
    fun whyNobodyListens() {
        fun problem(problem: DictationProblem) =
            screen.rest(screen.look.copy(problem = ComposerProblem.NoDictation(problem)))
        problem(DictationProblem.NothingHeard)
        rule.onNodeWithText("Nothing heard").assertIsDisplayed()
        screen.save(79)
        problem(DictationProblem.MicrophoneOff)
        rule.onNodeWithText("Settings").assertIsDisplayed()
        screen.save(80)
        problem(DictationProblem.Unknown)
        rule.onNodeWithText("Try again").assertIsDisplayed()
        screen.save(81)
    }

    @Test
    fun theGlassSaysWhatIsHeld() {
        screen.height = HALF
        val (picture, zip) = listOf("image/png", "application/zip").map { screen.hold(clip(it)) }
        picture.does {
            start()
            enter()
            move(428f, 676f)
        }
        rule.onNodeWithText("Drop to attach").assertIsDisplayed()
        screen.save(26)
        picture.does { drop(FINGER, FINGER) }
        assertEquals(listOf("take 1"), done())
        rule.onNodeWithText("Drop to attach").assertDoesNotExist()
        picture.does { end() }
        zip.does {
            start()
            enter()
            move(428f, 676f)
        }
        rule.onNodeWithText("Zip files can’t be attached").assertIsDisplayed()
        screen.save(28)
        zip.does { drop(FINGER, FINGER) }
        assertEquals(1, done().size)
    }

    private fun clip(kind: String) =
        ClipData(ClipDescription("", arrayOf(kind)), ClipData.Item("content://build.zeros.test/one".toUri()))

    private fun ForeignDrag.does(what: ForeignDrag.() -> Unit) {
        rule.runOnUiThread { what() }
        rule.waitForIdle()
    }

    private companion object {
        const val FINGER = 500f

        /** Beside another app. */
        val HALF = 454.dp
    }
}
