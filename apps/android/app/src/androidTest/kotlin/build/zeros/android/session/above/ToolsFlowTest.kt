package build.zeros.android.session.above

import android.app.Activity
import android.app.Instrumentation.ActivityResult
import android.content.Intent
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.runner.intent.IntentStubberRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SAMPLE_FIGMA
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ToolsFlowTest : AboveFlow() {
    private fun tools() {
        press("More")
        press("Connected tools")
    }

    private fun checkList(name: String) {
        waitFor(hasText("Needs you to sign in"))
        compose.onNodeWithText("Off").assertIsDisplayed()
        compose.onAllNodes(hasText("Not verified")).assertCountEquals(2)
        compose.onAllNodes(isToggleable()).assertCountEquals(0)
        compose.onNodeWithText("New ones are added in Zeros on the Mac.").assertIsDisplayed()
        compose.onNodeWithText("Send a message to see the tools").assertDoesNotExist()
        Screenshots.save(compose.pictureWithDialogs(), "composer-073-$name")
    }

    private fun newChat() {
        open()
        send("/clear")
        waitFor(hasText(workspace.name) and hasText("zeros"))
        assertEquals(0, prompts.size)
        tools()
    }

    @Test
    fun beforeTheFirstMessage() {
        newChat()
        checkList("rest")
        assertEquals(
            chat.id,
            app.cloud.requests
                .single { it.path.endsWith("/tools") }
                .ids
                .last(),
        )
    }

    @Test
    fun asleepWithoutStarting() {
        open(app.cloud.asleep)
        tools()
        waitFor(hasText("The workspace is asleep"))
        checkList("asleep")
        assertEquals(0, app.cloud.requests.count { it.path.endsWith("/start") })
    }

    @Test
    fun noToolsYet() {
        app.cloud.routes[TOOLS] = { buildJsonObject { put("tools", JsonArray(emptyList())) } }
        newChat()
        waitFor(hasText("No tools yet. Add them in Zeros on the Mac."))
        Screenshots.save(compose.pictureWithDialogs(), "composer-073-rest-empty")
    }

    @Test
    fun aViewerReadsWithoutTheAgent() {
        val other = app.cloud.viewOnly
        press(other.name)
        waitFor(hasText("View only"))
        tools()
        waitFor(hasText("Needs you to sign in"))
        assertFalse(app.cloud.isConnected(other))
    }

    @Test
    fun aFailedReadCanBeTriedAgain() {
        val list = app.cloud.routes.getValue(TOOLS)
        app.cloud.routes[TOOLS] = { throw SampleRefusal(500, "internal") }
        newChat()
        waitFor(hasText("Couldn’t load tools"))
        app.cloud.routes[TOOLS] = list
        press("Try again")
        waitFor(hasText("Needs you to sign in"))
        assertEquals(2, app.cloud.requests.count { it.path.endsWith("/tools") })
    }

    @Test
    fun signInInTheSleepingWorkspace() = signIn(asleep = true)

    @Test
    fun signInFromTheLiveList() = signIn(asleep = false)

    private fun signIn(asleep: Boolean) {
        val pages = mutableListOf<String?>()
        IntentStubberRegistry.load {
            if (it.action != Intent.ACTION_VIEW) return@load null
            pages += it.dataString
            ActivityResult(Activity.RESULT_CANCELED, null)
        }
        try {
            open(if (asleep) app.cloud.asleep else workspace)
            tools()
            if (!asleep) waitFor(hasText("12 tools"))
            val hint = "Needs you to sign in"
            waitFor(hasText(hint))
            val row = compose.onNodeWithText(hint)
            assertEquals("Sign in", row.fetchSemanticsNode().config[SemanticsActions.OnClick].label)
            row.performClick()
            app.waitUntil { pages.isNotEmpty() }
            assertEquals(listOf("https://example.com/sign-in"), pages)
            val start = app.cloud.requests.single { it.path.endsWith("/oauth/start") }
            assertEquals(SAMPLE_FIGMA, start.body.text("extensionId"))
            // Delivering the browser result can itself pause and resume the activity on Android.
            val readsBeforeLeaving = compose.runOnIdle { app.cloud.requests.count { it.path.endsWith("/tools") } }
            compose.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
            app.cloud.routes[TOOLS] = { buildJsonObject { put("tools", JsonArray(emptyList())) } }
            app.cloud.operations["tools.session.repositoryInventory"] = { _, _ ->
                buildJsonObject {
                    put("state", "ready")
                    put("entries", JsonArray(emptyList()))
                }
            }
            compose.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
            waitFor(hasText("No tools yet. Add them in Zeros on the Mac."))
            assertEquals(readsBeforeLeaving + 1, app.cloud.requests.count { it.path.endsWith("/tools") })
            assertEquals(
                0,
                app.cloud.requests.count { it.path.endsWith("/start") && !it.path.endsWith("/oauth/start") },
            )
        } finally {
            IntentStubberRegistry.reset()
        }
    }

    @Test
    fun aRefusedSignInBecomesAHint() {
        app.cloud.routes["GET /v1/organizations/{id}/extensions"] = { throw SampleRefusal(403, "forbidden") }
        newChat()
        val hint = "Needs you to sign in"
        press(hint)
        waitFor(
            hasText(hint) and
                androidx.compose.ui.test
                    .hasClickAction()
                    .not(),
        )
        compose.onNodeWithText(hint).assertHasNoClickAction()
    }

    private companion object {
        const val TOOLS = "GET /v1/cloud-v2/workspaces/{id}/chats/{id}/tools"
    }
}
