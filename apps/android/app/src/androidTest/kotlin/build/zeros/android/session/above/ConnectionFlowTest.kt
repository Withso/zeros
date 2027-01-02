package build.zeros.android.session.above

import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException

@RunWith(AndroidJUnit4::class)
class ConnectionFlowTest : AboveFlow() {
    private fun save(name: String) {
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(
            compose
                .onAllNodes(isRoot())
                .onFirst()
                .captureToImage()
                .asAndroidBitmap(),
            "session-$name",
        )
    }

    @Test
    fun accountRestart() = interruption(true, "restarting")

    @Test
    fun relayRestart() = interruption(false, "relay_restarting")

    @Test
    fun noLabel() = interruption(false, "")

    private fun interruption(
        account: Boolean,
        reason: String,
    ) {
        open()
        send("First")
        app.waitUntil { app.cloud.isConnected(workspace) && chat.state == LiveState.Working }
        send("Run the parity tests again and fix what fails")
        app.closeKeyboard()
        compose.runOnIdle { app.cloud.interrupt(if (account) null else workspace, if (account) 1012 else 1013, reason) }
        compose.mainClock.advanceTimeBy(2_000)
        compose.onNodeWithText(UPDATE).assertDoesNotExist()
        compose.mainClock.advanceTimeBy(4_000)
        if (reason.isEmpty()) {
            compose.onNodeWithText(UPDATE).assertDoesNotExist()
            compose.onNodeWithText("Waiting for connection").assertIsDisplayed()
            save("099-unlabelled")
        } else {
            compose.onNodeWithText(UPDATE).assertIsDisplayed()
            compose.onNodeWithText("Waiting for Zeros").assertIsDisplayed()
            save(if (account) "099-account" else "099-relay")
        }
        compose.runOnIdle { app.cloud.restoreLinks() }
        compose.mainClock.advanceTimeBy(30_000)
        compose.onNodeWithText(UPDATE).assertDoesNotExist()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 2 }
        assertEquals(2, prompts.size)
    }

    @Test
    fun aBriefRestartStaysQuiet() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        compose.runOnIdle {
            app.cloud.interrupt(workspace, 1013, "relay_restarting")
            app.cloud.restoreLinks()
        }
        compose.mainClock.advanceTimeBy(3_000)
        compose.onNodeWithText(UPDATE).assertDoesNotExist()
        compose.mainClock.advanceTimeBy(5_000)
        compose.onNodeWithText(UPDATE).assertDoesNotExist()
    }

    @Test
    fun rightsThatChangeWhileItConnectsDoNotEndTheLiveSession() {
        val connect = app.cloud.routes.getValue(CONNECT)
        var refusals = 2
        app.cloud.routes[CONNECT] = { call ->
            if (refusals-- > 0) throw SampleRefusal(409, "actor_changed")
            connect(call)
        }
        open()
        compose.mainClock.advanceTimeBy(5_000)
        play("question")
        press("Agent puzzle")
        press("Send answer")
        waitUntilGone(hasText("Send answer"))
        waitFor(hasText("Agent puzzle"))
        assertEquals(1, app.cloud.frames.count { it.text("type") == "AGENT_QUESTION_RESPONSE" })
    }

    @Test
    fun aMessageToAWorkspaceThatIsGoneSaysSo() {
        // Nothing was read yet, so the message waits for the count of Stops.
        app.cloud.routes[PROMPTS] = { throw IOException() }
        open()
        app.cloud.routes[PROMPTS] = { throw SampleRefusal(404, "not_found") }
        send("Run the parity tests again")
        app.closeKeyboard()
        waitFor(hasText("You have no access"))
        compose.onNodeWithText("Try again").assertDoesNotExist()
        save("no-access")
        assertEquals(0, prompts.size)
    }

    @Test
    fun aMessageWhileOnHoldSaysWhoCanHelp() {
        app.cloud.routes[POST] = { throw SampleRefusal(403, "organization_member_on_hold") }
        open()
        send("Run the parity tests again")
        app.closeKeyboard()
        waitFor(hasText("You’re on hold in Zeros. Ask an owner to free a seat."))
        compose.onNodeWithText("You have no access").assertDoesNotExist()
        save("on-hold")
        app.cloud.routes -= POST
    }

    @Test
    fun maintenance() {
        open()
        val post = app.cloud.routes.getValue(POST)
        app.cloud.routes[POST] = { throw SampleRefusal(503, "maintenance", "Service is temporarily unavailable") }
        send("Run the parity tests again and fix what fails")
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(1_000)
        compose.onNodeWithText(UPDATE).assertDoesNotExist()
        compose.onNodeWithText("Waiting for Zeros").assertDoesNotExist()
        compose.mainClock.advanceTimeBy(6_000)
        compose.onNodeWithText(UPDATE).assertIsDisplayed()
        compose.onNodeWithText("Waiting for Zeros").assertIsDisplayed()
        save("099-http")
        app.cloud.routes[POST] = post
        compose.mainClock.advanceTimeBy(60_000)
        compose.onNodeWithText(UPDATE).assertDoesNotExist()
        assertEquals(1, prompts.size)
    }

    @Test
    fun archivedStart() {
        val w = app.cloud.asleep
        open(w)
        send("Wake")
        app.closeKeyboard()
        app.waitUntil { w.state == WorkspaceState.Starting }
        val before = app.cloud.requests.count { it.path.endsWith("/start") }
        app.cloud.routes[POST.replace("POST", "GET")] = { throw IOException() }
        compose.runOnIdle {
            w.fields["archivedAt"] = JsonPrimitive("2026-01-01T00:00:00Z")
            app.cloud.change(w, WorkspaceState.Stopped)
        }
        waitFor(hasText("Archived"))
        compose.mainClock.advanceTimeBy(1_000)
        compose.onNodeWithText("Try again").assertDoesNotExist()
        compose.onNodeWithText("Workspace archived").assertIsDisplayed()
        assertEquals(before, app.cloud.requests.count { it.path.endsWith("/start") })
        save("096-archived-start")
    }

    @Test
    fun restoredWaitsForResume() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Wait for me")
        app.closeKeyboard()
        compose.runOnIdle {
            workspace.fields["archivedAt"] = JsonPrimitive("2026-01-01T00:00:00Z")
            app.cloud.change(workspace, WorkspaceState.Stopped)
        }
        waitFor(hasText("Workspace archived"))
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        compose.mainClock.advanceTimeBy(2_000)
        compose.runOnIdle {
            workspace.fields.remove("archivedAt")
            app.cloud.change(workspace, WorkspaceState.Running)
        }
        compose.mainClock.advanceTimeBy(30_000)
        assertEquals(1, prompts.size)
        assertEquals(0, app.cloud.requests.count { it.path.endsWith("/start") })
        press("Resume")
        app.waitUntil { prompts.size == 2 }
        assertEquals("Wait for me", prompts.last().text)
    }

    @Test
    fun briefMaintenanceNeverLabelsTheQueue() {
        open()
        val post = app.cloud.routes.getValue(POST)
        app.cloud.routes[POST] = {
            app.cloud.routes[POST] = post
            throw SampleRefusal(503, "maintenance", "Service is temporarily unavailable")
        }
        send("Try once")
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(250)
        compose.onNodeWithText("Waiting for Zeros").assertDoesNotExist()
        compose.onNodeWithText(UPDATE).assertDoesNotExist()
        compose.mainClock.advanceTimeBy(10_000)
        assertEquals(1, prompts.size)
    }

    @Test
    fun locallyTooLargeCanBeEdited() {
        open()
        send("a ".repeat(135_000))
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(0, app.cloud.requests.count { it.route == POST })
        compose.onNodeWithText("Edit").assertIsDisplayed()
        compose.onNodeWithText("Try again").assertDoesNotExist()
        save("096-local")
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("Short")
        press("Save")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Short", prompts.single().text)
    }

    @Test
    fun archiveDuringEdit() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Waiting")
        app.closeKeyboard()
        press("1 queued")
        press("More for this message")
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("Changed waiting")
        compose.runOnIdle {
            workspace.fields["archivedAt"] = JsonPrimitive("2026-01-01T00:00:00Z")
            app.cloud.change(workspace, WorkspaceState.Stopped)
        }
        waitFor(hasText("Archived"))
        compose.mainClock.advanceTimeBy(1_000)
        compose.onNodeWithText("Workspace archived").assertIsDisplayed()
        compose.onNodeWithText("Being changed").assertDoesNotExist()
        compose.onNodeWithText("Try again").assertDoesNotExist()
        save("096-archive-during-edit")
        compose.runOnIdle {
            workspace.fields.remove("archivedAt")
            app.cloud.change(workspace, WorkspaceState.Running)
        }
        waitFor(hasText("Editing queued message"))
        field.assertTextContains("Changed waiting")
        assertEquals(1, prompts.size)
    }

    @Test
    fun archivedWhileWaiting() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Run the parity tests again and fix what fails")
        app.closeKeyboard()
        compose.runOnIdle {
            workspace.fields["archivedAt"] = JsonPrimitive("2026-01-01T00:00:00Z")
            app.cloud.change(workspace, WorkspaceState.Stopped)
        }
        waitFor(hasText("Archived"))
        compose.mainClock.advanceTimeBy(1_000)
        compose.onNodeWithText("Workspace archived").assertIsDisplayed()
        compose.onNodeWithText("Try again").assertDoesNotExist()
        save("096-archived")
        holdWaitingMessage()
        press("Delete")
        waitUntilGone(hasText("Workspace archived"))
        compose.runOnIdle {
            workspace.fields.remove("archivedAt")
            app.cloud.change(workspace, WorkspaceState.Running)
            app.cloud.status(chat, LiveState.Idle)
        }
        compose.mainClock.advanceTimeBy(30_000)
        assertEquals(1, prompts.size)
    }

    @Test
    fun tooLargeCanBeEdited() {
        open()
        val post = app.cloud.routes.getValue(POST)
        app.cloud.routes[POST] = { throw SampleRefusal(413, "payload_too_large") }
        send("Run the parity tests again and fix what fails")
        app.closeKeyboard()
        waitFor(hasText("Too large to send"))
        compose.onNodeWithText("Try again").assertDoesNotExist()
        save("096-large")
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("Short")
        app.cloud.routes[POST] = post
        press("Save")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Short", prompts.single().text)
    }

    private companion object {
        const val CONNECT = "POST /v1/cloud-v2/workspaces/{id}/connect"
        const val PROMPTS = "GET /v1/cloud-v2/workspaces/{id}/prompts"
        const val POST = "POST /v1/cloud-v2/workspaces/{id}/prompts"
        const val UPDATE = "Zeros is being updated"
    }
}
