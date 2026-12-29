package build.zeros.android.session

import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AgentAvailabilityTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val field = compose.onNode(hasSetTextAction())
    private val send = compose.onNodeWithContentDescription("Send")
    private val reads get() = app.cloud.requests.count { it.path.endsWith("/agent-options") }
    private val prompts get() = app.cloud.requests.filter { it.method == "POST" && it.path.endsWith("/prompts") }

    private fun write(isNew: Boolean = true) {
        if (isNew) workspace.chats = emptyList()
        app.start()
        val home = compose.onNodeWithText(workspace.name)
        app.waitUntil { home.isDisplayed() }
        home.performClick()
        app.waitUntil { field.isDisplayed() }
        field.performClick()
        field.performTextInput("Use this easing")
    }

    @Test
    fun sendIsOffOnlyOnceThePhoneKnowsAndComesBackWhenAnAgentIsConnected() {
        val answer = CompletableDeferred<Unit>()
        var connected = false
        app.cloud.routes[OPTIONS] = {
            answer.await()
            if (connected) agentOptions(workspace.id) else noAgents(workspace.id)
        }
        write()
        send.assertIsEnabled()
        answer.complete(Unit)
        compose.waitForIdle()
        compose.onNodeWithText("No agent").assertExists()
        send.assertIsNotEnabled()
        Screenshots.save(compose.pictureWithDialogs(), "composer-071-none")
        send.performClick()
        field.assertTextContains("Use this easing")
        assertTrue(prompts.isEmpty())
        assertEquals(1, reads)
        compose.mainClock.advanceTimeBy(55_000)
        assertEquals(1, reads)
        connected = true
        compose.mainClock.advanceTimeBy(5_100)
        compose.waitForIdle()
        compose.onNodeWithText("Haiku 4.5").assertExists()
        compose.mainClock.advanceTimeBy(61_000)
        assertEquals(2, reads)
        send.assertIsEnabled().performClick()
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("claude-haiku-4-5", prompts.single().body.text("model"))
    }

    @Test
    fun agentOptionsWaitForTheAppToComeBack() {
        app.cloud.routes[OPTIONS] = { noAgents(workspace.id) }
        write()
        send.assertIsNotEnabled()
        compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        compose.mainClock.advanceTimeBy(61_000)
        assertEquals(1, reads)
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id) }
        compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        compose.waitForIdle()
        assertEquals(2, reads)
        send.assertIsEnabled()
    }

    @Test
    fun theAgentMenuSaysWhyNoneCanBeChosen() {
        app.cloud.routes[OPTIONS] = { noAgents(workspace.id) }
        write()
        compose.onNodeWithText("No agent").performClick()
        compose.onNodeWithText("No agent").performClick()
        compose.waitForIdle()
        assertEquals(2, reads)
        for (agent in listOf("Claude Code", "Codex", "Cursor")) {
            compose.onNodeWithText("$agent, Not set up").assertIsNotEnabled()
        }
        Screenshots.save(compose.pictureWithDialogs(), "composer-071-agents")
    }

    @Test
    fun anExistingChatStillGetsTheRefusalOfItsOwnAgent() {
        app.cloud.routes[OPTIONS] = { noAgents(workspace.id) }
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = {
            throw SampleRefusal(409, "agent_login_required", "Connect your claude account", "claude")
        }
        write(isNew = false)
        app.waitUntil { compose.onNodeWithText("No agent").isDisplayed() }
        send.assertIsEnabled().performClick()
        app.waitUntil { compose.onNodeWithText("Choose an agent").isDisplayed() }
        assertEquals("claude", prompts.single().body.text("agentId"))
    }

    @Test
    fun returnCannotStartAnUnconnectedAgent() {
        val keyboard =
            InputDevice
                .getDeviceIds()
                .asSequence()
                .mapNotNull { InputDevice.getDevice(it) }
                .firstOrNull { !it.isVirtual && it.supportsSource(InputDevice.SOURCE_KEYBOARD) }
        assumeNotNull(keyboard)
        val id = checkNotNull(keyboard).id
        app.cloud.routes[OPTIONS] = { noAgents(workspace.id) }
        write()
        send.assertIsNotEnabled()
        pressReturn(id)
        field.assertTextContains("Use this easing")
        assertTrue(prompts.isEmpty())
        app.cloud.routes[OPTIONS] = { agentOptions(workspace.id) }
        compose.mainClock.advanceTimeBy(61000)
        compose.waitForIdle()
        send.assertIsEnabled()
        pressReturn(id)
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(1, prompts.size)
    }

    private fun pressReturn(id: Int) {
        compose.runOnUiThread {
            for (action in listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
                val now = SystemClock.uptimeMillis()
                compose.activity.window.decorView.dispatchKeyEvent(
                    KeyEvent(now, now, action, KeyEvent.KEYCODE_ENTER, 0, 0, id, 0),
                )
            }
        }
        compose.waitForIdle()
    }
}

internal fun noAgents(workspace: String) =
    WireJson
        .parseToJsonElement(
            """
        {"workspaceId":"$workspace","agents":[
          {"id":"codex","name":"Codex","available":false,"defaultModel":null,"models":[]},
          {"id":"claude","name":"Claude","available":false,"defaultModel":null,"models":[]},
          {"id":"cursor","name":"Cursor","available":false,"defaultModel":null,"models":[]}
        ],"permissionModes":[{"id":"bypass","label":"Full access"},{"id":"plan","label":"Plan"}],
        "defaultPermissionMode":"bypass"}
        """,
        ).jsonObject
