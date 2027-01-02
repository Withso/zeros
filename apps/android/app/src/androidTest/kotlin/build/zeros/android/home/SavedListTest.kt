package build.zeros.android.home

import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleRequest
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.core.WorkspaceState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.io.IOException
import java.time.Duration
import java.time.Instant

/** What a later start of the app shows before the server answers. */
@RunWith(AndroidJUnit4::class)
class SavedListTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val now = Instant.now()
    private val tasks =
        (1..14).map { number ->
            SampleWorkspace(
                id = "44444444-4444-4444-8444-4444444445%02d".format(number),
                number = 100 + number,
                name = "Task $number",
                repository = "withso/tasks",
                branch = "task-$number",
                state = WorkspaceState.Stopped,
                createdAt = now - Duration.ofDays(2L + number),
                chats = emptyList(),
            )
        }

    /** What the list waits for, each time it is read. */
    private var answer = CompletableDeferred(Unit)
    private lateinit var list: suspend (SampleRequest) -> JsonObject

    private fun start() {
        app.cloud.workspaces += tasks
        list = app.cloud.routes.getValue(LIST)
        app.cloud.routes[LIST] = {
            answer.await()
            list(it)
        }
        app.start()
        app.waitUntil { text("Task 1").isDisplayed() }
    }

    /** The app starts again, and the server takes its time. */
    private fun startAgain(whileClosed: () -> Unit = {}) {
        answer = CompletableDeferred()
        app.resetPhone(whileClosed = whileClosed)
    }

    private fun text(words: String) = compose.onNodeWithText(words)

    private fun top(words: String) = text(words).getUnclippedBoundsInRoot().top

    private fun isLoading() = compose.onNodeWithContentDescription(LOADING).isDisplayed()

    private fun answer() {
        compose.runOnIdle { answer.complete(Unit) }
        compose.waitForIdle()
    }

    @Test
    fun theLastListIsThereAtOnceAndTheNewOneReplacesItInPlace() {
        start()
        compose.onNodeWithContentDescription("zeros, 2 workspaces").performClick()
        text(app.cloud.running.name).assertDoesNotExist()

        startAgain()
        text("Task 1").assertIsDisplayed()
        assertEquals(false, isLoading())
        // The fold and what else the person chose are those of the last time.
        text(app.cloud.running.name).assertDoesNotExist()
        picture("the-saved-list")

        text("Task 5").performTouchInput { swipeUp(centerY, centerY - 300.dp.toPx()) }
        compose.waitForIdle()
        val read = top("Task 8")
        tasks[11].updatedAt = now
        app.cloud.workspaces -= tasks[1]
        answer()
        text("Task 2").assertDoesNotExist()
        assertEquals("what is read stays in its place", read, top("Task 8"))
        text(app.cloud.running.name).assertDoesNotExist()
    }

    @Test
    fun aTapWhileTheNewListComesOpensTheWorkspaceUnderTheFinger() {
        start()
        startAgain()
        val finger = top("Task 3")
        text("Task 3").performTouchInput { down(center) }
        tasks[2].updatedAt = now
        answer()
        assertTrue("another one lies under the finger now", finger - top("Task 3") > 56.dp)
        text("Task 3").performTouchInput { up() }
        app.waitUntil { compose.onNodeWithContentDescription("Back").isDisplayed() }
        text("Task 3").assertIsDisplayed()
        text("tasks · Asleep").assertIsDisplayed()
    }

    @Test
    fun aWorkspaceOfTheLastListOpensBeforeTheServerAnswers() {
        start()
        startAgain()
        text(app.cloud.running.name).performClick()
        compose.mainClock.advanceTimeBy(1_000)
        text(app.cloud.running.name).assertIsDisplayed()
        picture("the-saved-list-opened")
        answer()
        app.waitUntil { compose.onNode(hasSetTextAction()).isDisplayed() }
        picture("the-saved-list-opened-answered")
    }

    @Test
    fun withoutAnAnswerTheLastListStays() {
        start()
        startAgain()
        compose.runOnIdle { answer.completeExceptionally(IOException()) }
        compose.waitForIdle()
        text("Task 1").assertIsDisplayed()
        text("Not up to date").assertIsDisplayed()
    }

    @Test
    fun searchDoesNotCallTheLastListComplete() {
        start()
        startAgain()
        compose.onNodeWithContentDescription("Search").performClick()
        compose.onNode(hasSetTextAction()).performTextInput("Brand new")
        text("No results for “Brand new”").assertDoesNotExist()
        answer()
        text("No results for “Brand new”").assertIsDisplayed()
    }

    @Test
    fun afterASignOutNothingOfTheLastListShows() {
        start()
        compose.onNodeWithContentDescription("Account and organization").performClick()
        text("Settings").performClick()
        text("Sign out").performClick()
        compose.waitForIdle()

        never("Task 1") { startAgain { app.store.signIn() } }
        assertTrue(isLoading())
    }

    @Test
    fun anOrganizationThatEndedShowsNothingOfItsLastList() {
        start()
        app.cloud.routes["GET /v1/me"] = {
            val me = SampleAccount.me("22222222-2222-4222-8222-222222222223")
            JsonObject(me + ("organizations" to JsonArray(me.getValue("organizations").jsonArray.drop(1))))
        }
        never("Task 1") { startAgain() }
        assertTrue(isLoading())
    }

    @Test
    fun aListTheServerRefusesIsGoneForGood() {
        start()
        startAgain()
        compose.runOnIdle { answer.completeExceptionally(SampleRefusal(404, "not_found")) }
        compose.waitForIdle()
        text("Task 1").assertDoesNotExist()
        never("Task 1") { startAgain() }
        assertTrue(isLoading())
    }

    private fun picture(name: String) = Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), name)

    /** Looks at every frame of the first seconds. */
    private fun never(
        words: String,
        start: () -> Unit,
    ) {
        compose.mainClock.autoAdvance = false
        start()
        repeat(120) {
            compose.mainClock.advanceTimeByFrame()
            text(words).assertDoesNotExist()
        }
        compose.mainClock.autoAdvance = true
    }

    private companion object {
        const val LIST = "GET /v1/cloud-v2/workspaces"
        const val LOADING = "Loading your workspaces"
    }
}
