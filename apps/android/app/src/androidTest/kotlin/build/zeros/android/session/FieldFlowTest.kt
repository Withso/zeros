package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WorkspaceState
import build.zeros.core.home.AccountPlace
import build.zeros.core.pulls.AgentJob
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Instant

/** The message field in a session, with the real core and a server in memory. */
@RunWith(AndroidJUnit4::class)
class FieldFlowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val field = compose.onNode(hasSetTextAction())

    @Before
    fun openHome() {
        app.cloud.routes["GET /v1/me"] = { SampleAccount.me(OTHER) }
        app.start()
        waitFor(hasText(workspace.name))
    }

    private fun waitFor(what: SemanticsMatcher) {
        app.waitUntil { compose.onAllNodes(what).fetchSemanticsNodes().isNotEmpty() }
    }

    private fun open(workspace: SampleWorkspace = this.workspace) {
        compose.onNodeWithText(workspace.name).performClick()
        waitFor(hasText(workspace.name) and hasText(workspace.repository.substringAfter('/'), substring = true))
    }

    private fun write(words: String) {
        waitFor(hasSetTextAction())
        field.performClick()
        field.performTextInput(words)
    }

    private fun goBack() {
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(app.cloud.asleep.name))
    }

    @Test
    fun sessionExtrasSleepingSuggestionsKeepTheDraftAndStartOnce() {
        open()
        write("Look at @run-s")
        waitFor(hasText("run-stream.tsx") and !hasSetTextAction())
        app.cloud.sleep(workspace)
        waitFor(hasText("zeros · Asleep"))
        compose.waitForIdle()
        compose.onNodeWithText("The workspace is asleep").assertIsDisplayed()
        compose.onNodeWithText("run-stream.tsx").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-151-files")
        field.performTextReplacement("/")
        compose.waitForIdle()
        compose.onNodeWithText("The workspace is asleep").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-151-commands")
        compose.onNodeWithText("Start").performClick()
        app.waitUntil { workspace.state == WorkspaceState.Starting }
        app.cloud.wake(workspace)
        waitFor(hasText("zeros · Working rows"))
        field.assertTextContains("/")
        assertEquals(1, app.cloud.requests.count { it.path.endsWith("/start") })
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    private val starts: Int get() = app.cloud.requests.count { it.path.endsWith("/start") }

    private fun sleepByTheRules(until: JsonPrimitive) {
        workspace.fields["wakesOnUseUntil"] = until
        app.cloud.sleep(workspace)
        waitFor(hasText("zeros · Asleep"))
        compose.waitForIdle()
    }

    @Test
    fun theButtonWakesALongSleepingWorkspaceWithAnExistingDraft() {
        open()
        write("Look at the total")
        sleepByTheRules(JsonNull)
        compose.onNodeWithText("Wake workspace").assertDoesNotExist()
        app.closeKeyboard()
        waitFor(hasText("Wake workspace"))
        compose.waitForIdle()
        assertEquals(0, starts)
        Screenshots.save(compose.pictureWithDialogs(), "session-wake-button")
        compose.onNodeWithText("Wake workspace").performClick()
        waitFor(hasText("Waiting for workspace"))
        Screenshots.save(compose.pictureWithDialogs(), "session-wake-waiting")
        app.cloud.wake(workspace)
        waitFor(hasText("zeros · Working rows"))
        compose.onNodeWithText("Waiting for workspace").assertDoesNotExist()
        field.assertTextContains("Look at the total")
        assertEquals(1, starts)
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun theFirstLetterWakesALongSleepingWorkspaceOnceAndKeepsTheRest() {
        open()
        sleepByTheRules(JsonNull)
        waitFor(hasText("Wake workspace"))
        field.performClick()
        compose.waitForIdle()
        assertEquals(0, starts)
        field.performTextInput("L")
        waitFor(hasText("Waiting for workspace"))
        field.performTextInput("ook at the total")
        app.waitUntil { starts == 1 }
        app.cloud.wake(workspace)
        waitFor(hasText("zeros · Working rows"))
        field.assertTextContains("Look at the total")
        assertEquals(1, starts)
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun aTapInTheFieldWakesAWorkspaceThatJustFellAsleep() {
        open()
        sleepByTheRules(JsonPrimitive(Instant.now().plusSeconds(600).toString()))
        compose.onNodeWithText("Wake workspace").assertDoesNotExist()
        assertEquals(0, starts)
        field.performClick()
        waitFor(hasText("Waiting for workspace"))
        app.waitUntil { starts == 1 }
    }

    @Test
    fun aSessionGoesOnWithWhatItRanWith() {
        open()
        write("Use the same timing")
        waitFor(hasText("Opus 5.6"))
        compose.onNodeWithText("Full access").assertDoesNotExist()
        compose.onNodeWithText("Opus 5.6").performClick()
        compose.onNodeWithText("Effort, High").assertIsDisplayed()
        compose.onNodeWithText("Full access").assertIsDisplayed()
    }

    @Test
    fun wordsWaitInTheirSessionUntilThePersonIsBack() {
        open()
        write("Use the same timing")
        goBack()
        open(app.cloud.asleep)
        waitFor(hasText("Send follow up"))
        compose.onNodeWithText("Use the same timing").assertDoesNotExist()
        goBack()
        open()
        waitFor(hasText("Use the same timing"))
    }

    @Test
    fun theListOfSessionsSaysWhereWordsWait() {
        open()
        write("Match this layout, and keep our colours")
        val home = (app.home.place.value as AccountPlace.Inside).home
        home.rooms.open(workspace.id).start()
        waitFor(hasText("Plan, ask, build…"))
        compose.onNode(hasText(workspace.name) and hasText("zeros")).performClick()
        waitFor(hasText("All chats"))
        compose.onNodeWithText("All chats").performClick()
        val waits = hasStateDescription("Unsent draft")
        waitFor(waits)
        compose.onNode(waits).assert(!hasText("Match this layout, and keep our colours")).performClick()
        waitFor(hasText("Match this layout, and keep our colours") and hasSetTextAction())
    }

    @Test
    fun aFileOfTheRepositoryGoesIntoTheWords() {
        open()
        write("Look at @run-s")
        waitFor(hasText("run-stream.tsx") and !hasSetTextAction())
        compose.onNode(hasText("run-stream.tsx") and !hasSetTextAction()).performClick()
        compose.waitForIdle()
        // The pill has marks around and in its name that nobody sees.
        val shown = field.fetchSemanticsNode().config[SemanticsProperties.EditableText].text
        val words = shown.filter { it.isLetterOrDigit() || it in " .-@" }.split(' ').filter { it.isNotEmpty() }
        assertEquals(listOf("Look", "at", "run-stream.tsx"), words)
    }

    @Test
    fun aWorkspaceThatSleepsStartsForItsFiles() {
        val asleep = app.cloud.asleep
        open(asleep)
        write("Look at @run-s")
        waitFor(hasText("The workspace is asleep"))
        assertEquals(WorkspaceState.Stopped, asleep.state)
        compose.onNodeWithText("Start").performClick()
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        app.cloud.wake(asleep)
        waitFor(hasText("run-stream.tsx") and !hasSetTextAction())
    }

    @Test
    fun aNewSessionWithWordsStaysAndOneWithoutGoes() {
        open()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val rooms = home.rooms.open(workspace.id)
        val first = rooms.start()
        waitFor(hasText(workspace.name) and hasText("zeros"))
        waitFor(hasText("Plan, ask, build…"))
        write("Try the new easing")
        app.waitUntil { rooms.state.value.room(first) != null }
        val second = rooms.start()
        app.waitUntil {
            rooms.state.value.current
                ?.id == second
        }
        waitFor(hasText("Plan, ask, build…"))
        rooms.show(first)
        waitFor(hasText("Try the new easing"))
        assertEquals(null, rooms.state.value.room(second))
    }

    @Test
    fun aClosedSessionOpensAgainWithTheFirstWords() {
        open()
        val chat = workspace.chats.first()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val rooms = home.rooms.open(workspace.id)
        rooms.close(chat.id)
        app.waitUntil { chat.isArchived }
        rooms.show(chat.id)
        waitFor(hasText("zeros · ${chat.title}"))
        write("One more thing")
        val send = compose.onNodeWithContentDescription("Send")

        app.cloud.chats.refusal = SampleRefusal(409, "session_busy")
        send.performClick()
        app.waitUntil { rooms.state.value.refusal != null }
        // It is kept in the card of the messages, and nothing was sent.
        waitFor(hasText("One more thing") and !hasSetTextAction())
        field.assertTextContains("")
        assertEquals(
            emptyList<String>(),
            app.cloud.prompts.sent
                .map { it.id },
        )

        app.cloud.chats.refusal = null
        waitFor(hasText("Try again"))
        compose.mainClock.advanceTimeBy(600)
        compose.onNodeWithText("Try again").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        assertFalse(chat.isArchived)
        waitFor(hasText("One more thing") and !hasSetTextAction())
    }

    @Test
    fun aMessageThatCouldNotBeChangedIsStillAChange() {
        open()
        val old = "how does the run stream loader work on iOS?"
        waitFor(hasText(old))
        compose.onNodeWithText(old).performTouchInput { longClick() }
        waitFor(hasText("Edit and send again"))
        compose.onNodeWithText("Edit and send again").performClick()
        waitFor(hasText(old) and hasSetTextAction())
        field.performTextReplacement("and on Android?")
        app.sends.isFull = true
        compose.onNodeWithContentDescription("Send").performClick()
        waitFor(hasText("Phone is full, not saved"))
        field.assertTextContains("and on Android?")

        app.sends.isFull = false
        compose.onNodeWithContentDescription("Send").performClick()
        app.waitUntil {
            app.cloud.prompts.sent
                .isNotEmpty()
        }
        waitFor(hasText("and on Android?") and !hasSetTextAction())
        compose.onNodeWithText(old).assertDoesNotExist()
    }

    /** Its words aren't the person's, so nothing of it may go into the field or stand there to be sent again. */
    @Test
    fun aJobThatCouldNotBeSavedLeavesTheFieldAlone() {
        open()
        write("Half a mess")
        val home = (app.home.place.value as AccountPlace.Inside).home
        val chat = home.chats.open(workspace.id, workspace.chats.first().id).address
        app.sends.isFull = true
        var isGiven: Boolean? = null
        CoroutineScope(Dispatchers.Unconfined).launch { isGiven = app.fields.give(home, chat, AgentJob("Repair it")) }
        app.waitUntil { isGiven != null }
        assertEquals(false, isGiven)
        compose.onNodeWithText("Phone is full, not saved").assertDoesNotExist()
        field.assertTextContains("Half a mess")
    }

    /** The last one ends with all that it still had to do. */
    @Test
    fun wordsStayWhenThePersonGoesToAnotherOrganization() {
        open()
        write("Use the same timing")
        val home = (app.home.place.value as AccountPlace.Inside).home
        val chat = home.chats.open(workspace.id, workspace.chats.first().id).address
        app.sends.isStuck = true
        compose.onNodeWithContentDescription("Send").performClick()
        waitFor(hasText("Send follow up"))
        app.home.enter(OTHER)
        app.waitUntil { (app.home.place.value as? AccountPlace.Inside)?.home !== home }
        compose.waitForIdle()
        assertEquals("Use the same timing", app.drafts[chat].words.text)
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun whoOnlyLooksHasNoField() {
        open(app.cloud.viewOnly)
        waitFor(hasText("Started", substring = true))
        field.assertDoesNotExist()
    }

    @Test
    fun theMessageOfAColleagueHasTheirName() {
        open(app.cloud.viewOnly)
        waitFor(hasText("Maya"))
        goBack()
        open()
        waitFor(hasText("how does the run stream loader work on iOS?"))
        compose.onNodeWithText("Ada").assertDoesNotExist()
    }

    private companion object {
        /** An organization of the same person. */
        const val OTHER = "44444444-4444-4444-8444-444444444444"
    }
}
