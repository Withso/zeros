package build.zeros.android.session.above

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WorkspaceState
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import build.zeros.core.trouble.TurnRecord
import kotlinx.serialization.json.JsonNull
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import build.zeros.session.R as SessionR

/** What a person can do with the messages that wait, up to what reaches the server. */
@RunWith(AndroidJUnit4::class)
class QueueFlowTest : AboveFlow() {
    private val said get() = prompts.map { it.text }

    private fun row(words: String) = hasText(words) and !hasSetTextAction()

    /** The agent works, and [words] wait for it. */
    private fun wait(vararg words: String) {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        for ((index, message) in words.withIndex()) {
            send(message)
            waitFor(hasText("${index + 1} queued"))
        }
        app.closeKeyboard()
        press("${words.size} queued")
        waitFor(row(words.last()))
        assertEquals(listOf("First"), said)
    }

    private fun agentIsDone() = compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }

    /** Long enough for anything that would still go by itself. */
    private fun stays(vararg words: String) {
        compose.mainClock.advanceTimeBy(20_000)
        compose.waitForIdle()
        assertEquals(words.toList(), said)
    }

    @Test
    fun takingBackAnAcceptedMessageWhileStartingSendsOnlyTheReplacement() {
        val asleep = app.cloud.asleep
        open(asleep)
        send("Original")
        app.closeKeyboard()
        waitFor(hasText("Waiting for the workspace"))
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("Replacement")
        press("Save")
        compose.runOnIdle { app.cloud.wake(asleep) }
        compose.mainClock.advanceTimeBy(5_000)
        compose.waitForIdle()
        assertEquals(listOf("Replacement"), prompts.filter { it.state != "cancelled" }.map { it.text })
    }

    private fun offline() {
        open()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("A")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
    }

    @Test
    fun aStopAfterTheLastSeenTurnCountsWhenTheFirstStatusReadFailed() {
        val path = "GET /v1/cloud-v2/workspaces/{id}/prompts"
        val list = app.cloud.routes.getValue(path)
        app.cloud.routes[path] = { throw IOException() }
        offline()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val transcript =
            checkNotNull(
                home.chats
                    .open(workspace.id, chat.id)
                    .state.value.transcript,
            )
        val turn = checkNotNull(TurnRecord.latest(transcript))
        compose.runOnIdle {
            app.cloud.routes[path] = list
            receipt(turn.id, "Earlier", "completed")
            receipt("mac", "Mac", "accepted")
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        stays("Earlier", "Mac")
        waitFor(hasText("Paused after Stop"))
    }

    @Test
    fun aStopOfTheVisibleTurnCountsWhenTheFirstReadFailed() {
        val restore = missFirstRead()
        offline()
        compose.runOnIdle {
            restore()
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        stays("Mac")
        waitFor(hasText("Paused after Stop"))
    }

    @Test
    fun aStopWithoutAMatchingReceiptStillPauses() {
        val restore = missFirstRead(visible = false)
        offline()
        compose.runOnIdle {
            restore()
            receipt("mac", "Mac", "accepted")
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        stays("Mac")
        waitFor(hasText("Paused after Stop"))
    }

    @Test
    fun aStopAlreadyShownBeforeSendDoesNotPauseAgain() {
        val restore = missFirstRead(stopped = true)
        offline()
        compose.runOnIdle {
            restore()
            app.cloud.isOnline = true
        }
        stays("Mac", "A")
    }

    @Test
    fun aSecondStopAfterRestartAndOfflineResumeStillPauses() {
        offline()
        compose.runOnIdle {
            receipt("mac", "Mac", "accepted")
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        waitFor(hasText("Paused after Stop"))
        compose.runOnIdle { app.cloud.isOnline = false }
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Paused after Stop"))
        press("Resume")
        compose.runOnIdle {
            receipt("second", "Mac", "accepted")
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        stays("Mac", "Mac")
        waitFor(hasText("Paused after Stop"))
        press("Resume")
        app.waitUntil { prompts.size == 3 }
        stays("Mac", "Mac", "A")
    }

    @Test
    fun aSecondStopAfterAnOfflineResumeStillPauses() {
        offline()
        compose.runOnIdle {
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        waitFor(hasText("Paused after Stop"))
        compose.runOnIdle { app.cloud.isOnline = false }
        press("Resume")
        compose.runOnIdle {
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        stays()
        waitFor(hasText("Paused after Stop"))
        press("Resume")
        app.waitUntil { prompts.size == 1 }
    }

    @Test
    fun aCloseAfterTheFirstOfTwoOfflineMessagesPausesTheSecond() {
        offline()
        send("B")
        app.closeKeyboard()
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.size == 1 && chat.state == LiveState.Working }
        compose.runOnIdle {
            chat.isArchived = true
            app.cloud.status(chat, LiveState.Idle)
        }
        stays("A")
        assertEquals(true, chat.isArchived)
    }

    @Test
    fun aServerWithoutTheStopCountStillTakesTheMessage() {
        app.cloud.prompts.supportsWake = false
        open()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("Older server")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.size == 1 }
        stays("Older server")
    }

    @Test
    fun anotherStopAfterTheFirstWakeNeedsResume() {
        val asleep = app.cloud.asleep
        open(asleep)
        compose.runOnIdle { app.cloud.isOnline = false }
        send("First")
        send("Next")
        app.closeKeyboard()
        waitFor(row("Next"))
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.size == 1 }
        waitFor(hasText("Waiting for the workspace"))
        compose.runOnIdle { app.cloud.wake(asleep) }
        app.waitUntil { asleep.chats.first().state == LiveState.Working }
        compose.runOnIdle { app.cloud.sleep(asleep) }
        waitFor(hasText("Paused after Stop"))
        stays("First")
        press("Resume")
        app.waitUntil { prompts.size == 2 }
        assertEquals(listOf("First", "Next"), said)
    }

    @Test
    fun aWaitingMessageIsChanged() {
        wait("Second")
        press("More for this message")
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.assertTextContains("Second")
        agentIsDone()
        stays("First")
        field.performTextReplacement("Second, but slower")
        press("Save")
        app.waitUntil { prompts.size == 2 }
        stays("First", "Second, but slower")
        waitUntilGone(hasText("Editing queued message"))
        field.assertTextContains("")
    }

    @Test
    fun aChangeThatCouldNotBeSavedIsStillAChange() {
        wait("Second")
        press("More for this message")
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("Second, but slower")
        app.sends.isFull = true
        press("Save")
        waitFor(hasText("Editing queued message"))
        field.assertTextContains("Second, but slower")
        agentIsDone()
        stays("First")
        app.sends.isFull = false
        press("Save")
        app.waitUntil { prompts.size == 2 }
        stays("First", "Second, but slower")
        field.assertTextContains("")
    }

    @Test
    fun checkingWhileReachingForCopyInTheList() = checkingWhileReachingForCopy(inList = true)

    @Test
    fun checkingWhileReachingForCopyOnTheCard() = checkingWhileReachingForCopy(inList = false)

    private fun checkingWhileReachingForCopy(inList: Boolean) {
        open()
        val path = "GET /v1/cloud-v2/workspaces/{id}/prompts"
        val list = app.cloud.routes.getValue(path)
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = {
            app.cloud.routes[path] = { throw IOException() }
            throw IOException()
        }
        send("First")
        compose.mainClock.advanceTimeBy(4_000)
        app.closeKeyboard()
        waitFor(hasText("Not sure if it arrived"))
        if (inList) {
            send("Second")
            app.closeKeyboard()
            press("Second")
            waitFor(row("First"))
        }

        fun menu() {
            if (inList) {
                compose.mainClock.advanceTimeBy(600)
                pressIn("First", "More for this message")
            } else {
                holdWaitingMessage()
            }
        }
        menu()
        val copy =
            compose
                .onNodeWithText("Copy")
                .fetchSemanticsNode()
                .boundsInRoot.center
        compose.runOnIdle { app.cloud.routes[path] = list }
        compose.mainClock.advanceTimeBy(9_000)
        compose.waitForIdle()
        // Delete may now be where the person saw Copy.
        compose.onAllNodes(isRoot())[0].performTouchInput { click(copy) }
        compose.waitForIdle()
        compose.onNodeWithText("Message deleted").assertDoesNotExist()
        compose.onNodeWithText("Delete").assertDoesNotExist()
        waitFor(hasText(if (inList) "One couldn’t be sent" else "Couldn’t be sent"))
        menu()
        press("Delete")
        press("Undo")
        waitFor(row("First"))
        assertEquals(emptyList<String>(), said)
    }

    @Test
    fun aDeletedMessageNeverGoes() {
        wait("Second")
        press("More for this message")
        press("Delete")
        waitFor(hasText("Message deleted"))
        waitUntilGone(row("Second"))
        agentIsDone()
        stays("First")
    }

    @Test
    fun aDeletedMessageComesBack() {
        wait("Second")
        press("More for this message")
        press("Delete")
        press("Undo")
        waitFor(hasText("1 queued"))
        press("1 queued")
        waitFor(row("Second"))
        agentIsDone()
        app.waitUntil { prompts.size == 2 }
        stays("First", "Second")
    }

    /** Only one notice stands below the title, and this one goes by itself. */
    @Test
    fun aDeletedMessageComesBackAlsoWhileSomethingIsMissing() {
        app.cloud.say(chat, *SampleScenes.history(turns = 400))
        open()
        waitFor(hasScrollToIndexAction())
        compose.runOnIdle { app.cloud.isOnline = false }
        val messages = compose.onNode(hasScrollToIndexAction())
        app.waitUntil {
            messages.performScrollToIndex(0)
            compose.onAllNodesWithText("Couldn’t load more").fetchSemanticsNodes().isNotEmpty()
        }
        send("Second")
        app.closeKeyboard()
        holdWaitingMessage()
        press("Delete")
        press("Undo")
        waitFor(row("Second"))
        waitFor(hasText("Couldn’t load more"))
    }

    @Test
    fun aMessageJoinsWhatTheAgentDoes() {
        wait("Second", "Third")
        waitFor(row("Third"))
        compose.mainClock.advanceTimeBy(600)
        pressIn("Third", "More for this message")
        press("Send now")
        app.waitUntil { prompts.size == 2 }
        assertEquals(listOf("First", "Third"), said)
        assertEquals(true, prompts.last().isSteer)
        agentIsDone()
        app.waitUntil { prompts.size == 3 }
        stays("First", "Third", "Second")
    }

    @Test
    fun withoutConnectionTheyWaitAndGoOnce() {
        open()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("Good morning")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        stays()
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.size == 1 }
        stays("Good morning")
        waitUntilGone(hasText("Waiting for connection"))
    }

    @Test
    fun aWorkspaceThatDidNotStartIsTriedAgain() {
        val asleep = app.cloud.asleep
        open(asleep)
        send("Good morning")
        app.closeKeyboard()
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        compose.runOnIdle { app.cloud.fail(asleep) }
        waitFor(hasText(reason))
        // First the card of the workspace, then the one of the message.
        compose.mainClock.advanceTimeBy(3_000)
        press("Try again")
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        compose.runOnIdle { app.cloud.wake(asleep) }
        waitUntilGone(hasText(reason))
        waitFor(row("Good morning"))
        app.waitUntil { asleep.chats.first().state == LiveState.Working }
        assertEquals(1, prompts.count { it.state != "cancelled" })
    }

    private val reason: String
        get() = compose.activity.getString(SessionR.string.workspace_details_failed_execution_first_boot_failed)

    /** One place says it, with one button. [where] names the place when it isn't so. */
    private fun assertPlace(
        where: String,
        why: Int,
        wake: Int,
        tryAgain: Int,
        reason: String,
    ) {
        compose.mainClock.advanceTimeBy(3_000)
        compose.waitForIdle()
        val shown =
            compose
                .onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Text), useUnmergedTree = true)
                .fetchSemanticsNodes()
                .flatMap { node -> node.config[SemanticsProperties.Text].map { it.text } }
        val counts = listOf(reason, "Wake workspace", "Try again").map { words -> shown.count { it == words } }
        assertEquals("$where: $shown", listOf(why, wake, tryAgain), counts)
    }

    @Test
    fun whyItDidNotStartStandsInOnePlaceWithOneButton() {
        val asleep = app.cloud.asleep
        asleep.fields["wakesOnUseUntil"] = JsonNull
        app.cloud.sleep(asleep)
        val why = reason.replace("Start it", "Wake it")
        open(asleep)
        waitFor(hasText("Wake workspace"))
        press("Wake workspace")
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        compose.runOnIdle { app.cloud.fail(asleep) }
        waitFor(hasText(why))
        assertPlace("the row", why = 1, wake = 1, tryAgain = 0, reason = why)
        Screenshots.save(compose.pictureWithDialogs(), "session-wake-reason")

        send("Good morning")
        app.closeKeyboard()
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        compose.runOnIdle { app.cloud.fail(asleep) }
        waitFor(hasText("Try again"))
        assertPlace("the message", why = 1, wake = 0, tryAgain = 1, reason = why)
        Screenshots.save(compose.pictureWithDialogs(), "session-wake-reason-message")
        press("Try again")
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        compose.runOnIdle { app.cloud.wake(asleep) }
        waitFor(row("Good morning"))
        assertEquals(1, prompts.count { it.state != "cancelled" })
    }
}
