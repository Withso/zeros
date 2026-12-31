package build.zeros.android.session.above

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.person
import build.zeros.android.cloud.SampleMessages.reading
import build.zeros.android.cloud.SampleTask
import build.zeros.android.pressBack
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.live.LiveState
import build.zeros.design.ZerosColors
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ScreenFlowTest : AboveFlow() {
    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), name)

    private fun text(words: String) = compose.onNodeWithText(words)

    private fun bounds(words: String) = text(words).getUnclippedBoundsInRoot()

    private fun title(name: String) {
        save(name)
        val button = bounds(workspace.name)
        val first = compose.onNodeWithText(workspace.name, useUnmergedTree = true).getUnclippedBoundsInRoot()
        val second = compose.onNodeWithText("zeros · Working rows", useUnmergedTree = true).getUnclippedBoundsInRoot()
        assertEquals(4f, (first.top - button.top).value, .5f)
        assertEquals(4f, (button.bottom - second.bottom).value, .5f)
    }

    private fun backgroundGap(below: SemanticsNodeInteraction = field) {
        val task = text("pnpm dev").fetchSemanticsNode()
        val next = below.fetchSemanticsNode()
        val from = task.boundsInRoot.center.y
        val to = next.boundsInRoot.center.y
        val picture = compose.pictureWithDialogs()
        val gap =
            (from.toInt() until to.toInt()).count {
                picture.getPixel(picture.width / 2, it) ==
                    ZerosColors.bg1.toArgb()
            }
        assertEquals(with(task.layoutInfo.density) { 6.dp.roundToPx() }, gap)
    }

    private fun backgroundTask() {
        open()
        app.cloud.background(chat, listOf(SampleTask("preview", "pnpm dev", "ready")))
        waitFor(hasText("1 task"))
        press("1 task")
        waitFor(hasText("pnpm dev"))
    }

    @Test
    fun backgroundWorkLeavesSpaceAboveTheField() {
        backgroundTask()
        backgroundGap()
    }

    @Test
    fun backgroundWorkLeavesSpaceWhileAsleep() {
        backgroundTask()
        app.cloud.sleep(workspace)
        waitFor(hasText("The workspace is asleep"))
        backgroundGap()
        press("1 background task")
        waitFor(hasText("1 task"))
        text("pnpm dev").assertDoesNotExist()
    }

    @Test
    fun backgroundAndQueueShareOneRowAndExpandAlone() {
        backgroundTask()
        press("1 background task")
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Next")
        waitFor(hasText("1 queued"))
        app.closeKeyboard()
        waitFor(hasText("1 task"))
        assertEquals(bounds("1 task").top.value, bounds("1 queued").top.value, .5f)
        save("session-tasks-and-queue")
        press("1 queued")
        waitFor(hasText("Next") and !hasSetTextAction())
        text("1 task").assertDoesNotExist()
        press("1 queued message")
        waitFor(hasText("1 task"))
    }

    @Test
    fun theTitleHasRoomAboveAnApproval() {
        app.fontScale = 2f
        open()
        play("approval")
        waitFor(hasText("Do you want to run this command?"))
        title("session-014")
    }

    @Test
    fun theTitleHasRoomWhileWriting() {
        app.fontScale = 2f
        open()
        write("match the desktop easing")
        app.keyboard = 280.dp
        title("composer-014")
    }

    @Test
    fun undoLeavesTheFirstMessageInSight() {
        app.fontScale = 2f
        open()
        press("More")
        text("Close chat").performScrollTo().performClick()
        waitFor(hasText("zeros · Snapshots on both phones"))

        waitFor(hasScrollToIndexAction())
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
        val undo = bounds("Chat closed")
        save("session-153-large")
        val started = compose.onNodeWithText("Started ", substring = true).getUnclippedBoundsInRoot()
        assertTrue(started.top - undo.bottom >= 3.5.dp)
    }

    @Test
    fun aWorkingChatLeadsAllChatsUntilItStops() {
        open()
        val old = workspace.chats[2]
        compose.runOnIdle { app.cloud.status(old, LiveState.Working) }
        text(workspace.name).performClick()
        press("All chats")
        waitFor(hasText("Chats and messages…"))
        val working = hasText(old.title) and hasStateDescription("Working")
        waitFor(working)
        save("session-138")
        assertTrue(bounds(old.title).top < bounds(chat.title).top)
        compose.onNode(working).assertIsDisplayed().assertTextEquals(old.title)
        compose.runOnIdle { app.cloud.status(old, LiveState.Idle) }
        // The last message is a few seconds after the start, right at the two-hour boundary.
        val age = hasText("1 hour ago") or hasText("2 hours ago")
        waitFor(hasText(old.title) and age)
        assertTrue(bounds(chat.title).top < bounds(old.title).top)
        compose.onNode(working).assertDoesNotExist()
        compose.onNode(hasText(old.title) and age).assertIsDisplayed()
        save("chats-stopped")
    }

    @Test
    fun anotherWorkspaceCanChangeTheDisplayWhileThisOneIsOpen() {
        open()
        app.openSecondWindow()
        waitFor(hasText(app.cloud.asleep.name))
        open(app.cloud.asleep)
        press("More")
        val option = "In-between messages"
        text(option).assertIsOn().performClick()
        app.secondWindow = null
        waitFor(hasText("zeros · Working rows"))
        press("More")
        text(option).assertIsOff().performClick()
    }

    @Test
    fun inBetweenMessagesFoldIntoTheStepsAcrossChats() {
        val middle = "I’ll switch both loaders."
        app.cloud.say(
            chat,
            person("Check both loaders"),
            reading("one.kt"),
            agent(middle),
            reading("two.kt"),
            agent("Both match."),
        )
        open()
        waitFor(hasText(middle))
        press("More")
        val option = "In-between messages"
        save("session-152-menu")
        text(option).assertIsOn().performClick()
        waitUntilGone(hasText(middle))
        text(workspace.name).performClick()
        text(workspace.chats[1].title).performClick()
        waitFor(hasText("zeros · Snapshots on both phones"))
        text(workspace.name).performClick()
        text(chat.title).performClick()
        waitFor(hasText("Both match."))
        text(middle).assertDoesNotExist()
        save("session-152-folded")
        press("Explored 2 files")
        text(middle).assertIsDisplayed()
        save("session-152")
        compose.pressBack()
        press("Back")
        waitFor(hasText(app.cloud.asleep.name))
        open()
        press("More")
        text(option).assertIsOff().performClick()
        waitFor(hasText(middle))
    }

    @Test
    fun aQuestionTakesThePlaceOfTheSetupLine() {
        app.cloud.setup.begin(workspace)
        open()
        waitFor(hasText("Setup"))
        send("merge it when both dry runs pass")
        app.waitUntil { chat.state == LiveState.Working }
        send("also update the gallery")
        send("then close the old one")
        play("approval")
        waitFor(hasText("Do you want to run this command?"))
        write("and write the note for the release")
        app.keyboard = 280.dp
        waitFor(hasText("Answer"))
        text("2 queued").assertDoesNotExist()
        save("composer-086")
        text("Setup").assertDoesNotExist()
    }

    @Test
    fun theLiftedBackgroundReachesPastBothSidesOfItsRow() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        for ((index, words) in listOf("Check both loaders", "Run the tests", "Write the note").withIndex()) {
            send(words)
            waitFor(hasText("${index + 1} queued"))
        }
        app.closeKeyboard()
        press("3 queued")
        compose.mainClock.advanceTimeBy(600)
        val other = bounds("Write the note")
        val row = text("Run the tests").fetchSemanticsNode()
        val density = row.layoutInfo.density
        val y = row.boundsInRoot.center.y
        val left = row.boundsInRoot.left.toInt() - with(density) { 46.dp.roundToPx() }
        val finger = Offset(row.boundsInRoot.center.x, y)
        val screen = compose.onAllNodes(isRoot())[0]
        compose.mainClock.autoAdvance = false
        try {
            screen.performTouchInput {
                down(finger)
                advanceEventTime(viewConfiguration.longPressTimeoutMillis + 1)
                move()
            }
            repeat(20) {
                compose.mainClock.advanceTimeByFrame()
                compose.waitForIdle()
            }
            val picture = compose.pictureWithDialogs()
            Screenshots.save(picture, "session-094")
            assertEquals(other, bounds("Write the note"))
            val inset = with(density) { 5.dp.roundToPx() }
            assertEquals(ZerosColors.bg4.toArgb(), picture.getPixel(left + inset, y.toInt()))
            assertEquals(ZerosColors.bg4.toArgb(), picture.getPixel(picture.width - left + 1, y.toInt()))
        } finally {
            screen.performTouchInput { up() }
            compose.mainClock.autoAdvance = true
        }
    }
}
