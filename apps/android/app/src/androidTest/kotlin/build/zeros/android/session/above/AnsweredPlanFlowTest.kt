package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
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

    private fun codex(
        denied: Boolean = false,
        text: String = PlanCardTest.PLAN.text,
    ) = SampleMessage(
        "p",
        "text",
        permission = if (denied) WireJson.parseToJsonElement("""{"state":"denied"}""").jsonObject else null,
    ) { at ->
        WireJson
            .parseToJsonElement(
                """{"id":"p","kind":"text","role":"agent",
                "phase":"commentary","messageId":"proposal","codexPlanReady":true,
                "createdAt":$at,"text":${JsonPrimitive(text)}}""",
            ).jsonObject
    }

    private fun parked() =
        SampleMessage("tool-row", "tool") { at ->
            WireJson
                .parseToJsonElement(
                    """{"id":"tool-row","kind":"tool","toolKind":"switch_mode","toolCallId":"step",
                "status":"pending","title":"ExitPlanMode","createdAt":$at,
                "rawInput":{"plan":${JsonPrimitive(PlanCardTest.PLAN.text)}},
                "rawOutput":{"zerosPlanReview":"review"}}""",
                ).jsonObject
        }

    private fun decide(
        plan: SampleMessage,
        action: String,
    ) {
        app.cloud.say(chat, SampleMessages.person("Plan"), plan)
        open()
        pending("Match the easing")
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
        waitFor(hasText(outcome))
        assertEquals(1, prompts.size)
        compose.onNodeWithText("Approve").assertDoesNotExist()
        compose.onNodeWithText("Reject").assertDoesNotExist()
        compose.onNodeWithText("Plan ready for review").assertDoesNotExist()
        compose.onNodeWithText(outcome).assertIsDisplayed()
        compose.onNodeWithText("Match the easing", substring = true).assertDoesNotExist()
    }

    private fun pending(words: String) {
        waitFor(hasText("Plan ready for review"))
        waitFor(hasText(words, substring = true))
        val body = compose.onNodeWithText(words, substring = true)
        body.assertIsDisplayed()
        val card = compose.onNodeWithText("Plan ready for review").getUnclippedBoundsInRoot()
        assertTrue(body.getUnclippedBoundsInRoot().bottom <= card.top)
    }

    private fun picture(name: String) {
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), name)
    }

    @Test
    fun livePlanStaysAboveTheNoteAndFoldsOnApproval() {
        open()
        play("plan")
        val words = "Compare both phones"
        pending(words)
        write(PlanCardTest.NOTE)
        app.keyboard = 281.dp
        waitFor(hasText("Approve with note"))
        field.assertTextContains(PlanCardTest.NOTE)
        pending(words)
        picture("session-060")
        val scale = app.fontScale
        compose.runOnIdle { app.fontScale = 2f }
        pending(words)
        picture("session-060-large")
        compose.runOnIdle { app.fontScale = scale }
        press("Approve with note")
        waitFor(hasText("Plan approved"))
        waitUntilGone(hasText("Plan ready for review"))
        waitUntilGone(hasText(words, substring = true))
        compose.onNodeWithText("Plan approved").performClick()
        waitFor(hasText(words, substring = true))
    }

    @Test
    fun theDecisionInHistoryFoldsThePlanEvenBeforeTheLiveRequestCloses() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        val frame =
            WireJson
                .parseToJsonElement(
                    """{"type":"AGENT_PERMISSION_REQUEST","permissionId":"review","request":{
                    "sessionId":"session","executionId":"execution-${chat.id}",
                    "toolCall":{"toolCallId":"step","title":"ExitPlanMode","kind":"switch_mode",
                    "status":"pending","rawInput":{"plan":"Compare both phones"}},
                    "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
                    {"optionId":"reject_once","name":"Deny","kind":"reject_once"}]}}""",
                ).jsonObject
        compose.runOnIdle { app.cloud.ask(chat, frame) }
        pending("Compare both phones")
        val yes = WireJson.parseToJsonElement("""{"outcome":"selected","optionId":"allow_once"}""").jsonObject
        val decision = checkNotNull(SampleMessages.settled(frame.getValue("request").jsonObject, yes))
        compose.runOnIdle { app.cloud.say(chat, decision) }
        waitFor(hasText("Plan approved"))
        compose.onNodeWithText("Compare both phones", substring = true).assertDoesNotExist()
    }

    @Test
    fun codexPlanStandsOnceAboveItsChoicesAfterRestart() {
        repeat(2) { chat.takeOut(chat.lastQuestion.id) }
        app.cloud.say(chat, SampleMessages.person("Plan the change", turn = "completed"), codex())
        open()
        choices("new-066")
        compose.runOnIdle { app.fontScale = 2f }
        restart()
        choices("new-066-large")
    }

    private fun choices(name: String) {
        pending("Match the easing")
        press("More choices")
        waitFor(hasText("Implement in new chat"))
        compose.onNodeWithText("Implement in new chat").assertIsDisplayed()
        picture(name)
    }

    @Test
    fun rejectingALongPlanKeepsAnEarlierAnswerInPlace() {
        repeat(2) { chat.takeOut(chat.lastQuestion.id) }
        repeat(20) {
            app.cloud.say(chat, SampleMessages.person("Question $it"), SampleMessages.agent("Answer $it."))
        }
        val steps = (1..100).joinToString("\n") { "$it. Check row $it" }
        app.cloud.say(chat, SampleMessages.person("Plan"), codex(text = steps))
        open()
        pending("Check row 100")
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
        val earlier = compose.onNodeWithText("Answer 0.")
        val before = earlier.assertIsDisplayed().getUnclippedBoundsInRoot().top
        press("Reject")
        waitUntilGone(hasText("Plan ready for review"))
        assertEquals(
            before.value,
            earlier
                .assertIsDisplayed()
                .getUnclippedBoundsInRoot()
                .top.value,
            1f,
        )
        press("New activity")
        waitFor(hasText("Plan rejected"))
        waitUntilGone(hasText("Check row 100", substring = true))
        press("Plan rejected")
        waitFor(hasText("Check row 1", substring = true))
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
