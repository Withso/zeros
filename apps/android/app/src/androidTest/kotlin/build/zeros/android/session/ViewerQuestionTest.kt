package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ViewerQuestionTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val title = "Plan ready for review"

    private fun openPlan(viewOnly: Boolean) {
        val workspace = if (viewOnly) app.cloud.viewOnly else app.cloud.running
        val plan =
            SampleMessage("plan", "text") { at ->
                WireJson
                    .parseToJsonElement(
                        """
                {"id":"plan","kind":"text","role":"agent","codexPlanReady":true,"createdAt":$at,
                "text":"# Plan title\n\n**One** thing"}
                """,
                    ).jsonObject
            }
        app.cloud.say(workspace.chats.first(), SampleMessages.person("Plan it", "start", "completed"), plan)
        app.start()
        app.waitUntil { compose.onNodeWithText(workspace.name).isDisplayed() }
        compose.onNodeWithText(workspace.name).performClick()
        app.waitUntil { compose.onNodeWithText(title).isDisplayed() }
    }

    @Test
    fun aRejectedPlanStaysDismissedWhenWriteAccessEnds() {
        openPlan(false)
        compose.mainClock.advanceTimeBy(650)
        compose.onNodeWithText("Reject").performClick()
        app.waitUntil { !compose.onNodeWithText(title).isDisplayed() }
        compose.runOnIdle {
            app.cloud.running.canWrite = false
            app.cloud.change(app.cloud.running)
        }
        app.waitUntil { compose.onNodeWithText("View only").isDisplayed() }
        compose.waitForIdle()
        compose.onNodeWithText(title).assertDoesNotExist()
    }

    @Test
    fun aPendingViewerPlanLeavesActionsUnderTheLastAnswer() {
        app.cloud.say(
            app.cloud.viewOnly.chats
                .first(),
            SampleMessages.person("What changed?", turn = "completed"),
            SampleMessages.agent("Added a button."),
        )
        openPlan(true)
        val prompt =
            compose
                .onNodeWithText("Plan it")
                .fetchSemanticsNode()
                .boundsInRoot.top
        for (action in listOf("Copy", "Share")) {
            val button = compose.onNodeWithContentDescription(action)
            button.assertIsDisplayed()
            assertTrue(button.fetchSemanticsNode().boundsInRoot.top < prompt)
        }
    }

    @Test
    fun aViewerReadsTheFormattedPlanOnceInTheChat() {
        openPlan(true)
        compose.onNodeWithText("# Plan title", substring = true).assertDoesNotExist()
        compose.onNodeWithText("**One**", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Plan title", substring = true).assertIsDisplayed()
        compose.onNodeWithText("One thing", substring = true).assertIsDisplayed()
        compose.onNodeWithText("Reject").assertDoesNotExist()
        Screenshots.save(compose.pictureWithDialogs(), "session-058-viewer")
    }

    @Test
    fun anApprovalIsVisibleOnlyWhileTheServerSaysItWaits() {
        val workspace = app.cloud.viewOnly
        val chat = workspace.chats.first()
        val title = "Do you want to run this command?"

        fun permission(state: String) =
            SampleMessage(
                "tool-shell",
                "tool",
                permission = WireJson.parseToJsonElement("""{"state":"$state"}""").jsonObject,
            ) { at ->
                WireJson
                    .parseToJsonElement(
                        """
                    {"id":"tool-shell","kind":"tool","title":"Bash","toolKind":"other","toolCallId":"shell",
                    "status":"pending","createdAt":$at,"rawInput":{"command":"pnpm test","description":"Run tests"}}
                    """,
                    ).jsonObject
            }
        app.cloud.say(chat, SampleMessages.person("Start checks", "start", "running"), permission("waiting"))
        app.start()
        app.waitUntil { compose.onNodeWithText(workspace.name).isDisplayed() }
        compose.onNodeWithText(workspace.name).performClick()
        app.waitUntil { compose.onNodeWithText("Start checks").isDisplayed() }
        compose.onNodeWithText(title).assertIsDisplayed().assertHasNoClickAction()
        compose.onNodeWithText("Allow once").assertDoesNotExist()
        Screenshots.save(compose.pictureWithDialogs(), "session-158-permission")
        app.cloud.say(chat, permission("allowed"), SampleMessages.agent("Started"))
        app.waitUntil { compose.onNodeWithText("Started").isDisplayed() }
        compose.onNodeWithText(title).assertDoesNotExist()
        assertTrue(app.cloud.requests.none { it.path.endsWith("/connect") })
    }

    @Test
    fun aDraftSurvivesLosingAndRegainingWriteAccess() {
        val workspace = app.cloud.running
        app.start()
        app.waitUntil { compose.onNodeWithText(workspace.name).isDisplayed() }
        compose.onNodeWithText(workspace.name).performClick()
        val field = compose.onNode(hasSetTextAction())
        app.waitUntil { field.isDisplayed() }
        field.performTextInput("Still writing")
        compose.runOnIdle {
            workspace.canWrite = false
            app.cloud.change(workspace)
        }
        app.waitUntil { compose.onNodeWithText("View only").isDisplayed() }
        field.assertDoesNotExist()
        compose.runOnIdle {
            workspace.canWrite = true
            app.cloud.change(workspace)
        }
        app.waitUntil { field.isDisplayed() }
        field.assertTextContains("Still writing")
    }

    @Test
    fun theSampleServerLetsAPromotedViewerConnect() {
        val workspace = app.cloud.viewOnly
        val chat = workspace.chats.first()
        val execution = "execution-${chat.id}"
        val question = """
            {"type":"AGENT_QUESTION_REQUEST","questionId":"loader","request":{
            "sessionId":"$execution","executionId":"$execution",
            "questionId":"loader","toolCallId":"loader","source":"native_dialog","blocking":true,
            "questions":[{"id":"q","prompt":"Which loader should a working row show?","multiSelect":false,
            "options":[{"id":"one","label":"Run stream"},{"id":"two","label":"Agent puzzle"}],"allowOther":true}]}}
        """
        app.cloud.ask(chat, WireJson.parseToJsonElement(question).jsonObject)
        showWaitingQuestion()
        compose.runOnIdle {
            workspace.canWrite = true
            app.cloud.change(workspace)
        }
        app.waitUntil { app.cloud.isConnected(workspace) && compose.onNodeWithText("Run stream").isDisplayed() }
        compose.onNodeWithText("Send answer").assertDoesNotExist()
        compose.runOnIdle {
            app.cloud.actingUserId = SampleAccount.ID
            app.cloud.status(chat, LiveState.Waiting)
        }
        app.waitUntil { compose.onNodeWithText("Send answer").isDisplayed() }
        compose.runOnIdle {
            workspace.canWrite = false
            app.cloud.change(workspace)
        }
        app.waitUntil { compose.onNodeWithText("View only").isDisplayed() }
        compose.onNodeWithText("Send answer").assertDoesNotExist()
    }

    private fun showWaitingQuestion() {
        val workspace = app.cloud.viewOnly
        val chat = workspace.chats.first()
        val prompt = "Which loader should a working row show?"
        val tool =
            SampleMessage("tool-loader", "tool") { at ->
                WireJson
                    .parseToJsonElement(
                        """
                {"id":"tool-loader","kind":"tool","title":"User input","toolKind":"question",
                "toolCallId":"loader","status":"in_progress","createdAt":$at,"rawInput":{"questions":[
                {"id":"q","prompt":"$prompt","question":"$prompt","multiSelect":false,"allowOther":true,
                "options":[{"id":"one","label":"Run stream (Recommended)","description":"The same as on the desktop"},
                {"id":"two","label":"Agent puzzle","description":"As it is today"},
                {"id":"three","label":"The logo, then the run stream","description":"The logo while nothing happens"}]}]}}
                """,
                    ).jsonObject
            }
        val request = "Match the desktop"
        val before = "Both loaders exist on iOS."
        app.cloud.say(chat, SampleMessages.person(request, "start", "running"), SampleMessages.agent(before), tool)
        app.start()
        app.waitUntil { compose.onNodeWithText(workspace.name).isDisplayed() }
        compose.onNodeWithText(workspace.name).performClick()
        app.waitUntil { compose.onNodeWithText("Agent puzzle").isDisplayed() }
        compose.onNodeWithText("Agent puzzle").assertIsDisplayed().assertHasNoClickAction()
        compose.onNodeWithText(prompt).assertHasNoClickAction()
    }

    @Test
    fun onlyTheOpenTurnShowsOptionsAndTheyArePlainText() {
        showWaitingQuestion()
        val chat =
            app.cloud.viewOnly.chats
                .first()
        val request = "Match the desktop"
        compose.onNodeWithText("View only").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-158")
        app.cloud.say(chat, SampleMessages.person(request, "start", "cancelled"), SampleMessages.agent("Stopped here"))
        app.waitUntil {
            compose.onNodeWithText("Stopped here").isDisplayed() &&
                !compose.onNodeWithText("Agent puzzle").isDisplayed()
        }
        compose.onNodeWithText("Agent puzzle").assertDoesNotExist()
        assertTrue(app.cloud.requests.none { it.path.endsWith("/connect") })
    }
}
