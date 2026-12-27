package build.zeros.android.session

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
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
    fun onlyTheOpenTurnShowsOptionsAndTheyArePlainText() {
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
