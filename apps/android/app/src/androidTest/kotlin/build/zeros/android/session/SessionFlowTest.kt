package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsProperties.StateDescription
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleRequest
import build.zeros.android.cloud.SampleWorkspace
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Instant

/** From Home into a workspace and back, with the real core and a server in memory. */
@RunWith(AndroidJUnit4::class)
class SessionFlowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running

    @Before
    fun openHome() {
        app.start()
        waitForHome()
    }

    private fun waitForHome() {
        app.waitUntil { app.cloud.workspaces.all { isShown(it) } }
    }

    private fun isShown(workspace: SampleWorkspace) =
        compose.onAllNodes(hasText(workspace.name)).fetchSemanticsNodes().isNotEmpty()

    /** The whole of the bar's title is one element for a screen reader. */
    private fun title(
        workspace: SampleWorkspace,
        session: String?,
    ): SemanticsNodeInteraction {
        val project = workspace.repository.substringAfter('/')
        val place = if (session == null) project else "$project · $session"
        return compose.onNode(hasText(workspace.name) and hasText(place))
    }

    private fun open(
        workspace: SampleWorkspace = this.workspace,
        session: String? = workspace.chats.first().title,
    ) {
        compose.onNodeWithText(workspace.name).performClick()
        app.waitUntil { title(workspace, session).isDisplayed() }
    }

    /** What was asked about the messages of [chat]. */
    private fun reads(chat: SampleChat) =
        app.cloud.requests.count {
            it.path.endsWith(
                "/history",
            ) && "messages" in "${it.body}" && chat.id in "${it.body}"
        }

    /** The sessions that the app asked the workspace to load. */
    private val loaded get() =
        app.cloud.frames
            .filter {
                it.text(
                    "type",
                ) == "AGENT_LOAD_SESSION"
            }.map { it.text("chatId") }

    @Test
    fun aTapOnHomeOpensTheWorkspaceAndBackLeadsThere() {
        open()
        compose.onNodeWithText(app.cloud.asleep.name).assertDoesNotExist()
        compose.onNodeWithContentDescription("Back").performClick()
        waitForHome()

        open()
        compose.pressBack()
        waitForHome()
        compose.onNodeWithText(workspace.name).assertIsDisplayed()
    }

    @Test
    fun anUnnamedChatShowsOnlyTheProjectBelowTheWorkspace() {
        val chat = workspace.chats.first()
        chat.title = "Untitled"
        compose.onNodeWithText(workspace.name).performClick()
        app.waitUntil { compose.onNodeWithContentDescription("More").isDisplayed() }
        title(workspace, null).assertIsDisplayed().assert(isHeading()).performClick()
        compose.onNodeWithText("All chats").assertIsDisplayed()
    }

    /** The chats of the workspace are read first and the messages after them, which is one wait for the person. */
    @Test
    fun theShapesOfAChatStayUntilItsMessagesAreThere() {
        val chats = CompletableDeferred<Unit>()
        val messages = CompletableDeferred<Unit>()
        val history = app.cloud.routes.getValue(HISTORY)
        app.cloud.routes[HISTORY] = { request ->
            if (request.body.text("op") == "chats.list") chats.await() else messages.await()
            history(request)
        }
        compose.onNodeWithText(workspace.name).performClick()
        val shapes = compose.onNodeWithContentDescription("Loading the chat")
        app.waitUntil { shapes.isDisplayed() }
        val chat = workspace.chats.first()
        app.cloud.say(chat, SampleMessages.agent("All there", id = "news"))

        compose.mainClock.autoAdvance = false
        chats.complete(Unit)
        // Every picture until the title names the chat, and some more.
        var left = A_SECOND
        app.waitUntil {
            compose.mainClock.advanceTimeByFrame()
            shapes.assertIsDisplayed()
            if (title(workspace, chat.title).isDisplayed()) left -= FRAME
            left <= 0
        }
        messages.complete(Unit)
        compose.mainClock.autoAdvance = true
        app.waitUntil { compose.onNodeWithText("All there").isDisplayed() }
        shapes.assertDoesNotExist()
    }

    @Test
    fun theSessionThatNeedsThePersonOpens() {
        val chat = workspace.chats[2]
        app.cloud.status(chat, LiveState.Waiting)
        app.waitUntil { compose.onNodeWithText(workspace.name).hasState("Needs") }
        open(session = chat.title)
        title(workspace, chat.title).assert(SemanticsMatcher.expectValue(StateDescription, "Needs you"))
        app.waitUntil { reads(chat) > 0 && loaded == listOf(chat.id) }
        app.cloud.say(chat, SampleMessages.reading("file.kt", isDone = false))
        app.cloud.status(chat, LiveState.Working)
        app.waitUntil { compose.onNodeWithText("Reading file.kt").isDisplayed() }
        app.waitUntil { title(workspace, chat.title).hasState(null) }
        app.cloud.status(chat, LiveState.Idle)
        app.waitUntil { title(workspace, chat.title).hasState(null) }
    }

    @Test
    fun whoComesBackSeesTheSessionThatNeedsThem() {
        val (first, _, third) = workspace.chats
        open()
        app.cloud.status(third, LiveState.Waiting)
        // Another app was in front.
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        compose.mainClock.advanceTimeBy(A_WHILE)
        title(workspace, first.title).assertIsDisplayed()

        compose.onNodeWithContentDescription("Back").performClick()
        waitForHome()
        open(session = third.title)
    }

    @Test
    fun onlyTheSessionOnScreenIsFollowed() {
        val chat = workspace.chats.first()
        open()
        app.waitUntil { reads(chat) > 0 && app.cloud.isConnected(workspace) }
        assertEquals(listOf(chat.id), loaded)
        val before = reads(chat)
        app.cloud.say(chat, SampleMessages.agent("One moment", id = "news"))
        app.waitUntil { reads(chat) > before }

        compose.onNodeWithContentDescription("Back").performClick()
        waitForHome()
        compose.mainClock.advanceTimeBy(A_WHILE)
        val after = reads(chat)
        app.cloud.say(chat, SampleMessages.agent("Done", id = "news"))
        compose.mainClock.advanceTimeBy(A_WHILE)
        assertEquals(after, reads(chat))
        assertFalse(app.cloud.isConnected(workspace))
    }

    @Test
    fun nothingIsReadBehindAnotherApp() {
        val chat = workspace.chats.first()
        open()
        app.waitUntil { reads(chat) > 0 && app.cloud.isConnected(workspace) }
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        compose.mainClock.advanceTimeBy(A_WHILE)
        val before = reads(chat)
        app.cloud.say(chat, SampleMessages.agent("Done", id = "news"))
        compose.mainClock.advanceTimeBy(A_WHILE)
        assertEquals(before, reads(chat))
        assertFalse(app.cloud.isConnected(workspace))

        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        app.waitUntil { reads(chat) > before && app.cloud.isConnected(workspace) }
        assertEquals(listOf(chat.id, chat.id), loaded)
    }

    @Test
    fun aWorkspaceThatSleepsIsReadAndConnectsOnceItRuns() {
        val asleep = app.cloud.asleep
        open(asleep, session = "Asleep")
        app.waitUntil { reads(asleep.chats.first()) > 0 }
        assertFalse(app.cloud.isConnected(asleep))
        app.cloud.wake(asleep)
        app.waitUntil { title(asleep, session = null).isDisplayed() && app.cloud.isConnected(asleep) }
    }

    @Test
    fun aWorkspaceThatIsBeingMadeSaysForHowLong() {
        val new = app.cloud.asleep
        compose.runOnIdle { app.cloud.make(new, since = Instant.now().minusSeconds(34)) }
        open(new, session = null)
        val line = hasText("Creating the workspace… 0:3", substring = true)
        app.waitUntil { compose.onNode(line).isDisplayed() }
        compose.onNodeWithText("No messages yet").assertDoesNotExist()
        app.cloud.wake(new)
        app.waitUntil { compose.onNodeWithText("No messages yet").isDisplayed() }
        compose.onNode(line).assertDoesNotExist()
    }

    @Test
    fun aSessionThatNobodyFindsIsNotCalledEmpty() {
        open()
        val home = (app.home.place.value as AccountPlace.Inside).home
        compose.runOnIdle { app.cloud.isOnline = false }
        home.rooms.open(workspace.id).show("a session that was deleted")
        app.waitUntil { compose.onNodeWithText("Try again").isDisplayed() }
        compose.onNodeWithText("No messages yet").assertDoesNotExist()
        compose.runOnIdle { app.cloud.isOnline = true }
        compose.onNodeWithText("Try again").performClick()
        app.waitUntil { title(workspace, workspace.chats.first().title).isDisplayed() }
    }

    @Test
    fun theWorkspaceOfAColleagueIsOnlyRead() {
        val other = app.cloud.viewOnly
        open(other, session = null)
        app.waitUntil { reads(other.chats.first()) > 0 }
        compose.mainClock.advanceTimeBy(A_WHILE)
        assertEquals(emptyList<SampleRequest>(), app.cloud.requests.filter { it.path.endsWith("/connect") })
    }

    @Test
    fun aListThatDidNotArriveIsAskedForAgain() {
        val history = app.cloud.routes.getValue(HISTORY)
        app.cloud.routes[HISTORY] = { throw SampleRefusal(500, "internal") }
        compose.onNodeWithText(workspace.name).performClick()
        app.waitUntil { compose.onNodeWithText("Couldn’t load this chat").isDisplayed() }
        app.cloud.routes[HISTORY] = history
        compose.onNodeWithText("Try again").performClick()
        app.waitUntil { title(workspace, workspace.chats.first().title).isDisplayed() }
        compose.onNodeWithText("Try again").assertDoesNotExist()
    }

    @Test
    fun aWorkspaceThatIsGoneLeadsHome() {
        open()
        app.cloud.routes[HISTORY] = { throw SampleRefusal(404, "not_found") }
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        compose.mainClock.advanceTimeBy(A_WHILE)
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        app.waitUntil { compose.onNodeWithText("This workspace is no longer available").isDisplayed() }
        compose.onNodeWithText("Back to Home").performClick()
        waitForHome()
    }

    @Test
    fun aWorkspaceThatIsDeletedSaysSoAtOnce() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        app.cloud.delete(workspace)
        app.waitUntil { compose.onNodeWithText("This workspace is no longer available").isDisplayed() }
        compose.onNodeWithText("Back to Home").performClick()
        app.waitUntil { isShown(app.cloud.asleep) && !isShown(workspace) }
    }

    private fun SemanticsNodeInteraction.hasState(state: String?): Boolean {
        val description = fetchSemanticsNode().config.getOrNull(StateDescription)
        return if (state == null) description == null else state in description.orEmpty()
    }

    private companion object {
        const val HISTORY = "POST /v1/cloud-v2/workspaces/{id}/history"

        /** In milliseconds, longer than a connection stays open for the next session. */
        const val A_WHILE = 10_000L
        const val A_SECOND = 1_000L
        const val FRAME = 16L
    }
}
