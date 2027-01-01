package build.zeros.android.session.above

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.live.LiveState
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WaitingMessagesTest : AboveFlow() {
    private fun picture(name: String) {
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), name)
    }

    private fun largePicture(name: String) {
        compose.runOnIdle { app.fontScale = 2f }
        picture("$name-large")
    }

    @Test
    fun oneMessageWaitsForTheAgent() {
        open()
        send("Check the release")
        app.waitUntil { chat.state == LiveState.Working }
        send("Check the labels")
        app.closeKeyboard()
        waitFor(hasText("1 queued"))
        picture("above-010")
        largePicture("above-010")
    }

    @Test
    fun aDraftStaysWhenTheKeyboardHidesTheAgents() {
        app.cloud.say(
            chat,
            SampleMessages.person("Review the layout", turn = "completed"),
            SampleMessages.helping("Review", "Review the labels"),
            SampleMessages.agent("I asked for a second opinion."),
        )
        open()
        send("Check the release")
        app.waitUntil { chat.state == LiveState.Working }
        send("Check the labels")
        app.closeKeyboard()
        waitFor(hasText("1 queued"))
        val scale = app.fontScale
        waitFor(hasText("1 agent"))
        picture("above-011")
        largePicture("above-011")
        compose.runOnIdle { app.fontScale = scale }
        field.performClick().performTextInput("One more thing")
        app.keyboard = 280.dp
        waitUntilGone(hasText("1 agent"))
        compose.onNodeWithText("1 queued").assertIsDisplayed()
        picture("above-013")
        largePicture("above-013")
        compose.runOnIdle { app.fontScale = scale }
        app.keyboard = 0.dp
        app.closeKeyboard()
        waitFor(hasText("1 agent"))
        press("1 queued")
        waitFor(hasText("Check the labels"))
        compose.onNodeWithText("1 agent").assertDoesNotExist()
        field.assertTextContains("One more thing")
    }

    @Test
    fun holdToEditWhileTheWorkspaceStarts() {
        open(app.cloud.asleep)
        send("Check the navigation labels")
        app.closeKeyboard()
        waitFor(hasText("Waiting for the workspace"))
        picture("waiting-workspace")
        largePicture("waiting-workspace")
        compose.onAllNodes(hasContentDescription("More for this message")).assertCountEquals(0)
        compose.onNodeWithText("Check the navigation labels").performTouchInput { longClick() }
        press("Edit")
        waitFor(hasText("Editing queued message"))
    }

    @Test
    fun messagesWaitingForTheAgentHaveACountAndARowMenu() {
        open()
        send("Check the release")
        app.waitUntil { chat.state == LiveState.Working }
        val messages = listOf("Check the labels", "Review the icons", "Test navigation")
        messages.forEach { send(it) }
        app.closeKeyboard()
        waitFor(hasText("3 queued"))
        compose.onNodeWithText(messages.first()).assertDoesNotExist()
        press("3 queued")
        waitFor(hasText(messages.last()))
        picture("above-012")
        compose.onAllNodes(hasContentDescription("Send now")).assertCountEquals(0)
        compose.onNodeWithText(messages.first()).performTouchInput {
            down(center)
            advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
            move()
            repeat(10) { moveBy(Offset(0f, 5.dp.toPx())) }
            up()
        }
        compose.waitForIdle()
        val first = compose.onNodeWithText(messages.first()).fetchSemanticsNode().boundsInRoot
        val second = compose.onNodeWithText(messages[1]).fetchSemanticsNode().boundsInRoot
        assertEquals(true, first.top > second.top)
        largePicture("above-012")
        pressIn(messages.last(), "More for this message")
        press("Send now")
        app.waitUntil { prompts.size == 2 }
        assertEquals(messages.last(), prompts.last().text)
        assertEquals(true, prompts.last().isSteer)
    }

    @Test
    fun offlinePreviewShowsThreeThenOpensAllFive() {
        open()
        compose.runOnIdle { app.cloud.isOnline = false }
        val messages = listOf("Review the layout", "Check contrast", "Verify labels", "Fix spacing", "Report results")
        send(messages.first())
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        picture("waiting-offline")
        val scale = app.fontScale
        largePicture("waiting-offline")
        compose.runOnIdle { app.fontScale = scale }
        messages.drop(1).forEach { send(it) }
        app.closeKeyboard()
        picture("waiting-preview")
        largePicture("waiting-preview")
        messages.take(3).forEach { compose.onNodeWithText(it).assertIsDisplayed() }
        compose.onNodeWithText(messages.last()).assertDoesNotExist()
        compose.onNodeWithText("2 more").performClick()
        waitFor(hasText(messages.last()))
        picture("waiting-offline-list")
        assertEquals(0, prompts.size)
    }
}
