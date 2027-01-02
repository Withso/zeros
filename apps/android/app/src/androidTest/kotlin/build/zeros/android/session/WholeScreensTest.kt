package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.assertAnswersInsideRoundCorners
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.text
import build.zeros.android.session.composer.ComposerSamples
import build.zeros.core.WorkspaceState
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.io.File
import java.time.Instant

/** The whole session with everything in its place at once: bar, chat, cards and message field never lie on each other. */
@RunWith(AndroidJUnit4::class)
class WholeScreensTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val chat = workspace.chats.first()
    private val scope = MainScope()
    private val scenes = SampleScenes(app.cloud, scope)

    @Before
    fun openSession() {
        app.start()
        waitFor(hasText(workspace.name))
        compose.onNodeWithText(workspace.name).performClick()
        waitFor(hasSetTextAction())
        waitFor(hasText("All 51 tests pass.", substring = true))
        app.waitUntil { app.cloud.isConnected(workspace) }
    }

    @After
    fun end() = scope.cancel()

    private fun waitFor(what: SemanticsMatcher) {
        app.waitUntil { compose.onAllNodes(what).fetchSemanticsNodes().isNotEmpty() }
    }

    private fun play(scene: String) = compose.runOnIdle { scenes.play(scene) }

    private fun send(words: String) {
        compose.onNode(hasSetTextAction()).performClick()
        compose.onNode(hasSetTextAction()).performTextInput(words)
        compose.waitForIdle()
        compose.onNode(hasContentDescription("Send") and hasClickAction()).performClick()
        compose.waitForIdle()
    }

    /** With [card] somewhere between the bar and the message field. */
    private fun check(
        name: String,
        card: SemanticsMatcher,
    ) {
        waitFor(card)
        compose.mainClock.advanceTimeBy(1_000)
        compose.waitForIdle()
        val field = compose.onNode(hasSetTextAction()).fetchSemanticsNode().boundsInRoot
        val bar = compose.onNode(hasContentDescription("Back")).fetchSemanticsNode().boundsInRoot
        val shown =
            compose
                .onAllNodes(card)
                .onFirst()
                .fetchSemanticsNode()
                .boundsInRoot
        assertTrue("$shown lies on the field $field", shown.bottom <= field.top)
        assertTrue("$shown lies on the bar $bar", shown.top >= bar.bottom)
        val root = compose.onAllNodes(isRoot()).onFirst()
        Screenshots.save(root.captureToImage().asAndroidBitmap(), "whole-$name")
    }

    @Test
    fun aFinishedTurn() = check("001", hasText("All 51 tests pass.", substring = true))

    @Test
    fun aQuestion() {
        play("question")
        check("045", hasText("Which loader should a working row show?"))
    }

    @Test
    fun anApproval() {
        play("approval")
        check("052", hasText("Do you want to run this command?"))
    }

    @Test
    fun aPlan() {
        play("plan")
        check("058", hasText("Plan ready for review"))
    }

    private fun openPill(label: String) {
        val pill = hasText(label) and hasClickAction()
        waitFor(pill)
        compose.onNode(pill).assertIsDisplayed().performClick()
    }

    @Test
    fun agentsInTheBackground() {
        play("background")
        openPill("1 task")
        check("040", hasText("pnpm dev", substring = true) and hasClickAction())
    }

    @Test
    fun aMessageThatWaits() {
        send("Make the loader faster")
        app.waitUntil { chat.state == LiveState.Working }
        send("And compare both phones")
        app.closeKeyboard()
        check("queued", hasText("1 queued") and hasClickAction())
        compose.assertAnswersInsideRoundCorners(compose.onNode(hasText("1 queued") and hasClickAction()))
        openPill("1 queued")
        check("090", hasText("And compare both phones") and !hasSetTextAction())
        compose.onNodeWithText("1 queued message").performClick()
        waitFor(hasText("1 queued") and hasClickAction())
        compose.onNodeWithText("And compare both phones").assertDoesNotExist()
        assertEquals(
            listOf("Make the loader faster"),
            app.cloud.prompts.sent
                .map { it.text },
        )
    }

    @Test
    fun aPictureAlone() {
        val picture = ComposerSamples(compose.activity).screenshot
        val file = TileContent.File("Screenshot.png", "image/png", File(picture).length(), picture, picture)
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        compose.onNode(hasSetTextAction()).performClick()
        compose.runOnIdle { app.drafts.change(address) { Draft(tiles = listOf(Tile("shot", file))) } }
        waitFor(hasContentDescription("Send") and hasClickAction() and isEnabled())
        compose.onNode(hasContentDescription("Send") and hasClickAction()).performClick()
        app.waitUntil { app.drafts[address].isEmpty && chat.state == LiveState.Working }
        val shown = hasContentDescription("Screenshot.png")
        waitFor(shown)
        // The screenshot is nearly white, and its place is dark until the phone has it.
        app.waitUntil {
            val picture = compose.onNode(shown).captureToImage()
            picture.toPixelMap()[picture.width / 2, picture.height / 8].luminance() > 0.5f
        }
        check("picture", shown)
        compose.onNode(shown).assertWidthIsEqualTo(150.dp).assertHeightIsEqualTo(200.dp)
    }

    @Test
    fun aMessageThatWaitsBelowAQuestion() {
        send("Make the loader faster")
        app.waitUntil { chat.state == LiveState.Working }
        send("And compare both phones")
        app.closeKeyboard()
        waitFor(hasText("1 queued") and hasClickAction())
        play("question")
        check("two-cards", hasText("Which loader should a working row show?"))
        compose.onNodeWithText("1 queued").assertDoesNotExist()
        compose.onNodeWithText("And compare both phones").assertDoesNotExist()
        compose.runOnIdle { app.cloud.answerElsewhere(chat) }
        openPill("1 queued")
        check("after-question", hasText("And compare both phones") and !hasSetTextAction())
        assertEquals(
            listOf("Make the loader faster"),
            app.cloud.prompts.sent
                .map { it.text },
        )
    }

    @Test
    fun aMessageThatWaitsForTheWorkspace() {
        compose.runOnIdle { app.cloud.sleep(workspace) }
        waitFor(hasText("Asleep", substring = true))
        send("Good morning")
        app.closeKeyboard()

        fun posts() = app.cloud.requests.filter { it.method == "POST" && it.path.endsWith("/prompts") }
        app.waitUntil { posts().isNotEmpty() }
        assertEquals("0.1.0", posts().single().body.text("expectedStopCount"))
        app.waitUntil { workspace.state == WorkspaceState.Starting }
        check("087", hasText("Waiting for the workspace"))
        assertEquals(
            listOf("Good morning"),
            app.cloud.prompts.sent
                .map { it.text },
        )
        assertEquals(1, posts().size)
        assertTrue(app.cloud.requests.none { it.path.endsWith("/start") })
    }

    @Test
    fun aMessageThatWaitsForANewWorkspace() {
        val new = app.cloud.asleep
        compose.runOnIdle { app.cloud.make(new, since = Instant.now().minusSeconds(34)) }
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(new.name))
        compose.onNodeWithText(new.name).performClick()
        waitFor(hasText("Creating the workspace…", substring = true))
        send("Give the rows on Home the run stream, and make them move as on the Mac")
        app.closeKeyboard()
        check("088", hasText("Waiting for the workspace"))
        compose.onNodeWithContentDescription("Stop the agent").performClick()
        app.waitUntil { app.cloud.requests.any { it.path.endsWith("/stop") } }
    }

    @Test
    fun withTheKeyboard() {
        play("plan")
        waitFor(hasText("Plan ready for review"))
        compose.onNode(hasSetTextAction()).performClick()
        compose.onNode(hasSetTextAction()).performTextInput("Leave the gallery out")
        check("060", hasText("Plan ready for review"))
    }
}
