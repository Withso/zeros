package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.core.WireJson
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AnsweredPlanFlowTest : AboveFlow() {
    init {
        app.cloud.takesPlanReviews = true
    }

    private fun tick() {
        compose.mainClock.advanceTimeBy(25_000)
        compose.waitForIdle()
    }

    private fun codex(denied: Boolean = false) =
        SampleMessage(
            "p",
            "text",
            permission = if (denied) WireJson.parseToJsonElement("""{"state":"denied"}""").jsonObject else null,
        ) { at ->
            WireJson
                .parseToJsonElement(
                    """{"id":"p","kind":"text","role":"agent",
                "codexPlanReady":true,"createdAt":$at,"text":"# Build"}""",
                ).jsonObject
        }

    private fun parked() =
        SampleMessage("tool-row", "tool") { at ->
            WireJson
                .parseToJsonElement(
                    """{"id":"tool-row","kind":"tool","toolKind":"switch_mode","toolCallId":"step",
                "status":"pending","title":"ExitPlanMode","createdAt":$at,
                "rawInput":{"plan":"# Build"},"rawOutput":{"zerosPlanReview":"review"}}""",
                ).jsonObject
        }

    private fun decide(
        plan: SampleMessage,
        action: String,
    ) {
        app.cloud.say(chat, SampleMessages.person("Plan"), plan)
        open()
        app.cloud.holdHistory = true
        press(action)
        app.waitUntil { prompts.size == 1 }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        tick()
    }

    private fun restart() {
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        tick()
    }

    private fun checkDecision(outcome: String) {
        assertEquals(1, prompts.size)
        compose.onNodeWithText("Approve").assertDoesNotExist()
        compose.onNodeWithText("Reject").assertDoesNotExist()
        compose.onNodeWithText("Plan ready for review").assertDoesNotExist()
        compose.onNodeWithText(outcome).assertIsDisplayed()
    }

    @Test
    fun oldPlan() {
        decide(codex(), "Approve")
        restart()
        if (compose.onAllNodes(hasText("Approve")).fetchSemanticsNodes().isNotEmpty()) press("Approve")
        tick()
        checkDecision("Plan approved")
    }

    @Test
    fun thePlanStaysDecidedWhileTheAgentWorksAcrossAReconnect() {
        app.cloud.say(chat, SampleMessages.person("Plan"), codex())
        open()
        app.cloud.holdHistory = true
        press("Approve")
        app.waitUntil { chat.state == LiveState.Working }
        app.cloud.isOnline = false
        app.waitUntil { !app.cloud.isConnected(workspace) }
        app.cloud.isOnline = true
        app.waitUntil { app.cloud.isConnected(workspace) }
        tick()
        checkDecision("Plan approved")
    }

    @Test
    fun parkedPlanAfterRestart() {
        decide(parked(), "Approve")
        restart()
        checkDecision("Plan approved")
    }

    @Test
    fun rejectedParkedPlanAfterRestart() {
        decide(parked(), "Reject")
        restart()
        checkDecision("Plan rejected")
    }

    @Test
    fun aRefusalLeavesTheChoiceOpen() {
        app.cloud.say(chat, SampleMessages.person("Plan"), parked())
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = { throw SampleRefusal(400, "refused") }
        open()
        press("Approve")
        waitFor(hasText("Try again"))
        restart()
        compose.onNodeWithText("Try again").assertIsDisplayed()
        compose.onNodeWithText("Reject").assertIsDisplayed()
        assertEquals(0, prompts.size)
    }

    @Test
    fun theOtherDevicesRecordedDecisionWins() {
        decide(codex(), "Approve")
        checkDecision("Plan approved")
        compose.runOnIdle {
            app.cloud.holdHistory = false
            app.cloud.say(chat, codex(denied = true))
        }
        waitFor(hasText("Plan rejected"))
        restart()
        checkDecision("Plan rejected")
        compose.onNodeWithText("Plan approved").assertDoesNotExist()
    }
}
