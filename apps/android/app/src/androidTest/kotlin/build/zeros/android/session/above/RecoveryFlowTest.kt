package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RecoveryFlowTest : AboveFlow() {
    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "session-$name")

    @Test
    fun aPhotoThatOnlyHistoryNamesNeedsToBeAttachedAgain() {
        val files = WireJson.parseToJsonElement("""[{"name":"a.png","mimeType":"image/png","kind":"image"}]""")
        val photo = SampleMessages.person("Look here", "photo", "failed", attachments = files)
        app.cloud.say(chat, photo, SampleMessages.failure("photo", null))
        open()
        press("Try again")
        field.assertTextContains("Look here")
        assertEquals(0, prompts.size)
        compose.onNodeWithText("Attach the files again").assertIsDisplayed()
    }

    @Test
    fun aNewModelGetsTheOriginalRequestButShowsContinue() {
        open()
        play("model")
        waitFor(hasText("Opus 5.6 isn’t available"))
        save("120")
        press("Choose a model")
        press("Sonnet 5.6")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("run the tests on both phones", prompts.single().text)
        assertEquals("Continue", prompts.single().shown)
    }

    private fun limit(openChat: Boolean = true) {
        val failed = SampleMessages.failure("start", "rate-limited")
        val reset = System.currentTimeMillis() + 60_000L
        val limit =
            SampleMessage(failed.id, failed.kind) {
                JsonObject(failed.payload(it) + ("limitResetsAt" to JsonPrimitive(reset)))
            }
        app.cloud.say(chat, SampleMessages.person("Resume later", "start", "failed"), limit)
        if (openChat) open()
        waitFor(hasText("Usage limit reached"))
    }

    @Test
    fun theResetTimeComesBesideTheProvider() {
        limit()
        compose.onNodeWithText("Continue").assertIsDisplayed()
        compose.onNodeWithText("Continue then").assertDoesNotExist()
        save("117")
        press("Continue")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Resume later", prompts.single().text)
    }

    @Test
    fun aLimitDoesNotResumeAPausedMessage() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Keep paused")
        waitFor(hasText("Keep paused") and !hasSetTextAction())
        press("Stop the agent")
        app.waitUntil { chat.state == LiveState.Idle }
        waitFor(hasText("Paused after Stop"))
        limit(openChat = false)
        compose.onNodeWithText("Continue then").assertDoesNotExist()
        compose.mainClock.advanceTimeBy(65_000)
        compose.waitForIdle()
        assertEquals(listOf("First"), prompts.map { it.text })
        press("Continue")
        app.waitUntil { prompts.size >= 2 }
        assertEquals(listOf("First", "Resume later"), prompts.map { it.text })
        waitFor(hasText("Paused after Stop"))
    }

    @Test
    fun aReplacedTurnNeverGetsAnAutomaticRetry() {
        limit()
        compose.onNodeWithText("Continue then").assertDoesNotExist()
        compose.runOnIdle {
            chat.takeOut("start")
            app.cloud.say(chat, SampleMessages.person("Replacement", "replacement", "completed"))
        }
        waitFor(hasText("Replacement"))
        compose.mainClock.advanceTimeBy(65_000)
        compose.waitForIdle()
        assertEquals(0, prompts.size)
    }

    @Test
    fun aResetCannotStartAStoppedWorkspace() {
        limit()
        compose.onNodeWithText("Continue then").assertDoesNotExist()
        compose.runOnIdle {
            app.cloud.change(workspace, WorkspaceState.Stopped)
        }
        compose.mainClock.advanceTimeBy(65_000)
        compose.waitForIdle()
        assertEquals(0, prompts.size)
        assertEquals(0, app.cloud.requests.count { it.path.endsWith("/start") })
    }

    @Test
    fun aFailedCompactionCanBeTriedAgain() {
        val failed = SampleMessages.failure("start", null)
        val long =
            SampleMessage(failed.id, failed.kind) {
                JsonObject(failed.payload(it) + ("code" to JsonPrimitive("contextWindowExceeded")))
            }
        app.cloud.say(chat, SampleMessages.person("Make room", "start", "failed"), long)
        open()
        waitFor(hasText("This chat is too long"))
        compose.onNodeWithText("Compact").assertIsDisplayed()
        save("121")
        val tool =
            SampleMessage("tool-room", "tool") { at ->
                buildJsonObject {
                    put("id", "tool-room")
                    put("kind", "tool")
                    put("toolCallId", "room")
                    put("toolKind", "compaction")
                    putJsonObject("rawInput") { put("trigger", "manual") }
                    put("title", "Compacting")
                    put("status", "failed")
                    put("createdAt", at)
                    putJsonObject("rawOutput") { put("error", "Compaction failed") }
                }
            }
        app.cloud.answers["AGENT_COMPACT"] = { app.cloud.say(chat, tool) }
        press("Compact")
        waitFor(hasText("Couldn’t make room"))
        compose.onNodeWithText("Couldn’t make room").assertIsDisplayed()
        compose.onNodeWithText("Try again").assertIsDisplayed()
        save("043")
    }

    @Test
    fun puttingAwayAToolLastsInThisChat() {
        fun hint(id: String) =
            SampleMessage(id, "error_notice") { at ->
                buildJsonObject {
                    put("id", id)
                    put("kind", "error_notice")
                    put("createdAt", at)
                    put("severity", "warning")
                    put("recoverable", true)
                    put("code", "mcp-tool-call")
                    put("message", "Linear needs sign-in. Connect the server to continue.")
                    putJsonObject("cloud") {
                        put("source", "mcp")
                        put("serverId", "linear")
                        put("reason", "sign-in-required")
                    }
                }
            }
        val title = "Linear needs you to sign in"
        app.cloud.say(chat, SampleMessages.person("Find the issue", "first", "completed"), hint("first-warning"))
        open()
        waitFor(hasText(title))
        save("126")
        press("Close")
        waitUntilGone(hasText(title))
        app.cloud.say(
            chat,
            SampleMessages.person("Try again", "second", "completed"),
            hint("second-warning"),
            SampleMessages.agent("No issue found"),
        )
        waitFor(hasText("No issue found"))
        compose.onNodeWithText(title).assertDoesNotExist()
    }
}
