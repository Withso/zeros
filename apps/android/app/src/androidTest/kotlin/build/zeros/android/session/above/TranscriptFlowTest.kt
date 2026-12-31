package build.zeros.android.session.above

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.SMALL_TEXT
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleChanges
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.person
import build.zeros.android.cloud.SampleMessages.reading
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class TranscriptFlowTest : AboveFlow() {
    private fun clearHistory() {
        // The sample session starts with two turns.
        repeat(2) { chat.takeOut(chat.lastQuestion.id) }
    }

    private fun pictures(name: String) {
        Screenshots.save(compose.pictureWithDialogs(), "chat-$name")
        compose.runOnIdle { app.fontScale = 2f }
        Screenshots.save(compose.pictureWithDialogs(), "chat-$name-large")
        compose.runOnIdle { app.fontScale = SMALL_TEXT }
    }

    @Test
    fun olderAnswersKeepTheirMenu() {
        clearHistory()
        app.cloud.say(
            chat,
            person("Check the list"),
            agent("All items are present."),
            person("Sort it"),
            agent("Sorted."),
        )
        open()
        waitFor(hasText("Sorted."))
        pictures("answer-actions")
        for (button in listOf("Copy", "Share")) {
            compose.onAllNodes(hasContentDescription(button)).assertCountEquals(1)
        }
        val hold = SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick)
        compose
            .onNode(hold and hasAnyDescendant(hasText("All items are present.")))
            .performSemanticsAction(SemanticsActions.OnLongClick)
        compose.onNodeWithText("Copy").assertIsDisplayed()
        compose.onNodeWithText("Share").assertIsDisplayed()
    }

    @Test
    fun filesLeadTheSteps() {
        clearHistory()
        app.cloud.say(
            chat,
            person("Sort the list of files and check the order in both views"),
            reading("list.kt"),
            agent("The list is now sorted by folder. Both views show the same order."),
        )
        app.cloud.git.endTurn(chat, SampleChanges.redesign)
        open()
        waitFor(hasText("Edited 5 files"))
        pictures("turn-summary")
        compose.onNodeWithText("Edited 5 files").performClick()
        waitFor(hasText("OldEasingTests.swift"))
        pictures("turn-files")
    }

    @Test
    fun aDecisionOpensItsPlanAndAnswersStandAlone() {
        clearHistory()
        app.cloud.say(
            chat,
            person("Check the list"),
            agent("Sorted."),
            person("Plan the next change", turn = "running"),
            reading("list.kt"),
            agent("I will check both screens."),
        )
        app.cloud.status(chat, LiveState.Working)
        open()
        play("plan")
        press("Approve")
        waitFor(hasText("Plan approved"))
        val interim = compose.onNodeWithText("I will check both screens.").getUnclippedBoundsInRoot()
        for (button in listOf("Copy", "Share")) {
            val bounds = compose.onNodeWithContentDescription(button).getUnclippedBoundsInRoot()
            assertTrue(bounds.bottom <= interim.top)
        }
        play("question")
        press("Agent puzzle")
        press("Send answer")
        waitUntilGone(hasText("Send answer"))
        waitFor(hasText("Agent puzzle"))
        pictures("decisions")
        compose.onNodeWithText("Which loader should a working row show?").assertDoesNotExist()
        compose.onNodeWithText("Plan approved").performClick()
        waitFor(hasText("Compare both phones", substring = true))
    }

    @Test
    fun adjacentNoticesShareALine() {
        fun mode(
            from: String,
            to: String,
        ) = SampleMessage(to, "mode_switch") { at ->
            buildJsonObject {
                put("id", to)
                put("kind", "mode_switch")
                put("createdAt", at)
                put("source", "agent")
                put("axis", "permission")
                put("from", from)
                put("to", to)
            }
        }
        clearHistory()
        app.cloud.say(
            chat,
            person("Check the permissions"),
            mode("default", "plan"),
            mode("plan", "bypass"),
            agent("Ready."),
        )
        open()
        waitFor(hasText("Ready."))
        pictures("notices")
        compose.onNodeWithText("Plan, Full access").assertIsDisplayed()
    }

    @Test
    fun workingMarkAppearsOnlyInTheChatWhenWorkIsInView() {
        clearHistory()
        app.cloud.say(
            chat,
            person("Review the list and check whether both views show the same files", turn = "running"),
            reading("folders.kt"),
            agent("I will compare the folders first."),
            reading("list.kt", isDone = false),
        )
        app.cloud.status(chat, LiveState.Working)
        open()
        waitFor(hasText("Reading list.kt"))
        compose.onNode(hasText(workspace.name) and hasStateDescription("Working")).assertDoesNotExist()
        pictures("working")
    }

    @Test
    fun workingMarkFollowsTheVisibleLine() {
        repeat(12) { app.cloud.say(chat, person("Check item $it"), agent("Checked $it.")) }
        app.cloud.say(chat, person("Read the list", turn = "running"), reading("list.kt", isDone = false))
        app.cloud.status(chat, LiveState.Working)
        open()
        val step = hasText("Reading list.kt")
        val title = hasText(workspace.name) and hasStateDescription("Working")
        for (size in listOf(SMALL_TEXT, 2f)) {
            compose.runOnIdle { app.fontScale = size }
            waitFor(step)
            compose.onNode(title).assertDoesNotExist()
            compose.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
            waitFor(title)
            compose.onNode(step).assertDoesNotExist()
            val name = if (size == SMALL_TEXT) "chat-working-away" else "chat-working-away-large"
            Screenshots.save(compose.pictureWithDialogs(), name)
            compose.onNodeWithContentDescription("Go to the newest message").performClick()
            waitFor(step)
            compose.onNode(title).assertDoesNotExist()
        }
    }
}
