package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.hasFeature
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ServerFailureTest : AboveFlow() {
    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "session-$name")

    private fun outage(overloaded: Boolean) {
        open()
        send("Compare the two previews")
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle {
            val first = prompts.single()
            first.state = "failed"
            first.modelOverloaded = overloaded
            app.cloud.say(
                chat,
                SampleMessages.person(first.text, first.id, "failed"),
                SampleMessages.failure(first.id, "provider-unavailable"),
            )
            app.cloud.status(chat, LiveState.Idle)
        }
        compose.mainClock.advanceTimeBy(5_000)
    }

    @Test
    fun overloadOffersOneModelChange() {
        outage(true)
        waitFor(hasText("Choose a model"))
        save("120-overload")
        press("Choose a model")
        press("Sonnet 5.6")
        app.waitUntil { prompts.size == 2 }
        compose.mainClock.advanceTimeBy(4_000)
        assertEquals(listOf("Compare the two previews", "Continue"), prompts.map { it.shown })
        assertEquals(prompts.first().text, prompts.last().text)
        assertEquals("claude-sonnet-5-6", prompts.last().body.text("model"))
    }

    @Test
    fun effortAloneDoesNotResend() {
        outage(true)
        press("Choose a model")
        compose.onNodeWithText("Effort", substring = true).performClick()
        press("Medium")
        compose.mainClock.advanceTimeBy(4000)
        assertEquals(1, prompts.size)
        compose.onNodeWithText("Choose a model").assertExists()
    }

    @Test
    fun outageIsNotAnOverload() {
        outage(false)
        waitFor(hasText("The agent stopped"))
        save("116-outage")
        compose.onNodeWithText("Choose a model").assertDoesNotExist()
    }

    private fun full(shared: Boolean) {
        workspace.fields["following"] = if (shared) JsonPrimitive(false) else JsonNull
        app.resetPhone()
        waitFor(hasText(workspace.name))
        val error = SampleMessages.failure("first", "provider-unavailable")
        val marked =
            SampleMessage(error.id, error.kind, contextFull = true) { at ->
                JsonObject(error.payload(at) + ("code" to JsonPrimitive("context_length_exceeded")))
            }
        app.cloud.say(chat, SampleMessages.person("Compare the two previews", "first", "failed"), marked)
        open()
        waitFor(hasText(if (shared) "This chat can’t go on" else "This chat is too long"))
        assertEquals(
            true,
            app.cloud.requests.any {
                it.body.text("op") == "messages.range" &&
                    it.hasFeature("context-compact-v1")
            },
        )
    }

    @Test
    fun explicitContextLimit() {
        full(false)
        compose.onNodeWithText("Compact").assertIsDisplayed()
        save("121-context")
    }

    @Test
    fun sharedContextLimit() {
        full(true)
        compose.onNodeWithText("New chat").assertIsDisplayed()
        compose.onNodeWithText("Compact").assertDoesNotExist()
        save("121-shared")
    }
}
