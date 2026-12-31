package build.zeros.android.session.above

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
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

    @Test
    fun stopByAccessibilityStillWorksImmediatelyAfterSend() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        write("Follow up")
        waitFor(hasContentDescription("Stop the agent"))
        compose.onNodeWithContentDescription("Send").performTouchInput { click() }
        compose.onNodeWithContentDescription("Stop the agent").performSemanticsAction(SemanticsActions.OnClick)
        app.waitUntil { chat.state == LiveState.Idle }
    }

    @Test
    fun tappingSendTwiceDoesNotStopTheAgent() = repeatSend(atRest = false)

    @Test
    fun tappingSendTwiceAtRestDoesNotStopTheAgent() = repeatSend(atRest = true)

    private fun repeatSend(atRest: Boolean) {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        write("Next")
        if (atRest) app.closeKeyboard() else app.keyboard = 281.dp
        waitFor(hasContentDescription("Stop the agent"))
        compose.waitForIdle()
        val root = compose.onNode(isRoot() and hasAnyDescendant(hasSetTextAction()))
        val point =
            compose
                .onNodeWithContentDescription(
                    "Send",
                ).assertIsEnabled()
                .fetchSemanticsNode()
                .boundsInRoot.center
        root.performTouchInput { click(point) }
        compose.mainClock.advanceTimeBy(80)
        root.performTouchInput { click(point) }
        compose.mainClock.advanceTimeBy(600)
        compose.waitForIdle()
        assertEquals(LiveState.Working, chat.state)
        waitFor(hasText("Next") and !hasSetTextAction())
        compose.onNodeWithContentDescription("Stop the agent").performClick()
        app.waitUntil { chat.state == LiveState.Idle }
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
