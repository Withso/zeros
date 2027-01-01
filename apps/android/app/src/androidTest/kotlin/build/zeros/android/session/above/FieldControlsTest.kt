package build.zeros.android.session.above

import android.os.SystemClock
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.touch
import build.zeros.core.live.LiveState
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class FieldControlsTest : AboveFlow() {
    private fun begin() {
        open()
        field.performClick()
        app.keyboard = 281.dp
        compose.waitForIdle()
    }

    @Test
    fun aFollowUpReplacesDictationWithSendUntilCleared() {
        begin()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Working) }
        val stop = hasContentDescription("Stop the agent")
        waitFor(stop)
        val dictate = compose.onNodeWithContentDescription("Dictate")
        val send = compose.onNodeWithContentDescription("Send")
        field.performTextInput("Also update the gallery")
        compose.waitForIdle()
        compose.onNode(stop).assertIsDisplayed()
        send.assertIsEnabled().assertIsDisplayed()
        dictate.assertDoesNotExist()
        field.performTextClearance()
        compose.waitForIdle()
        compose.onNode(stop).assertIsDisplayed()
        dictate.assertIsDisplayed()
        send.assertDoesNotExist()
    }

    private fun writeFollowUp() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        write("Next")
        waitFor(hasContentDescription("Stop the agent"))
    }

    @Test
    fun stopByAccessibilityStillWorksImmediatelyAfterSend() {
        writeFollowUp()
        compose.onNodeWithContentDescription("Send").performTouchInput { click() }
        compose.onNodeWithContentDescription("Stop the agent").performSemanticsAction(SemanticsActions.OnClick)
        app.waitUntil { chat.state == LiveState.Idle }
    }

    @Test
    fun closingTheKeyboardBetweenTapsKeepsTheAgentWorking() {
        writeFollowUp()
        val send = compose.onNodeWithContentDescription("Send").fetchSemanticsNode()
        val sent = compose.touch(send.boundsInWindow.center, SystemClock.uptimeMillis())
        app.closeKeyboard()
        val stop = compose.onNodeWithContentDescription("Stop the agent").fetchSemanticsNode()
        compose.touch(stop.boundsInWindow.center, sent + 80)
        assertEquals(LiveState.Working, chat.state)
        press("1 queued")
        waitFor(hasText("Next") and !hasSetTextAction())
    }

    @Test
    fun cancelledTouchAndAccessibilitySendLeaveStopAvailable() {
        writeFollowUp()
        val send = compose.onNodeWithContentDescription("Send")
        send.performTouchInput {
            down(center)
            cancel()
        }
        send.performSemanticsAction(SemanticsActions.OnClick)
        compose.onNodeWithContentDescription("Stop the agent").performTouchInput { click() }
        app.waitUntil { chat.state == LiveState.Idle }
    }

    @Test
    fun tappingSendTwiceDoesNotStopTheAgent() = repeatSend(atRest = false, gap = 380)

    @Test
    fun tappingSendTwiceAtRestDoesNotStopTheAgent() = repeatSend(atRest = true, gap = 80)

    @Test
    fun holdingStopJustBeforeHalfASecondDoesNotStopTheAgent() = repeatSend(atRest = false, gap = 499, hold = 700)

    @Test
    fun stopWorksHalfASecondAfterSend() = repeatSend(atRest = false, gap = 500, shouldStop = true)

    private fun repeatSend(
        atRest: Boolean,
        gap: Long,
        hold: Long = 16,
        shouldStop: Boolean = false,
    ) {
        writeFollowUp()
        if (atRest) app.closeKeyboard() else app.keyboard = 281.dp
        compose.waitForIdle()
        val send = compose.onNodeWithContentDescription("Send").assertIsEnabled()
        val point = send.fetchSemanticsNode().boundsInWindow.center
        val sent = compose.touch(point, SystemClock.uptimeMillis())
        // Stall delivery after Send while the two touches keep their original timestamps.
        compose.runOnUiThread { SystemClock.sleep(550) }
        val stop = compose.onNodeWithContentDescription("Stop the agent")
        check(stop.fetchSemanticsNode().boundsInWindow.contains(point))
        val released = compose.touch(point, sent + gap, hold)
        compose.mainClock.advanceTimeBy(600)
        compose.waitForIdle()
        if (shouldStop) {
            app.waitUntil { chat.state == LiveState.Idle }
            waitFor(hasText("Paused after Stop"))
            return
        }
        assertEquals(LiveState.Working, chat.state)
        waitFor(hasText("1 queued"))
        compose.touch(point, released + 600)
        app.waitUntil { chat.state == LiveState.Idle }
        waitFor(hasText("Paused after Stop"))
        waitFor(hasText("Next") and !hasSetTextAction())
    }

    @Test
    fun onlyTheModelAndActivePlanAppearBesideAdd() {
        begin()
        compose.onNodeWithText("Opus 5.6").assertIsDisplayed().performClick()
        compose.onNodeWithText("Effort", substring = true).assertIsDisplayed()
        press("Full access")
        press("Plan, Reads and plans, changes nothing")
        waitFor(hasText("What should the agent plan?"))
        compose.onNodeWithText("Plan").assertIsDisplayed().performClick()
        press("Full access, Changes files and runs commands")
        waitFor(hasText("Send follow up"))
        compose.onNodeWithText("Plan").assertDoesNotExist()
        compose.onNodeWithText("Full access").assertDoesNotExist()
    }

    @Test
    fun typingFiltersCommandsAndSkillsTogether() {
        begin()
        field.performTextInput("/co")
        waitFor(hasText("/compact"))
        compose.onNodeWithText("/context").assertIsDisplayed()
        compose.onNodeWithText("/compact").assertIsSelected()
        compose.onNodeWithText("All").assertDoesNotExist()
        compose.onNodeWithText("Commands").assertDoesNotExist()
        compose.onNodeWithText("Skills").assertDoesNotExist()
        compose.onNodeWithContentDescription("Dictate").assertIsDisplayed()
        compose.onNodeWithContentDescription("Send").assertIsEnabled()
        field.performTextReplacement("/ar")
        waitFor(hasText("parity"))
        compose.onNodeWithText("parity").assertIsDisplayed()
        compose.onNodeWithText("/clear").assertIsDisplayed()
        compose.onNodeWithText("/compact").assertDoesNotExist()
    }
}
