package build.zeros.android.session.above

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleSends
import build.zeros.android.cloud.SampleStore
import build.zeros.android.session.workspace.pictureWithDialogs
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SentNamesFlowTest : AboveFlow() {
    private fun pick(
        words: String,
        label: String,
    ) {
        field.performTextInput(words)
        val choice = hasText(label) and !hasSetTextAction()
        waitFor(choice)
        compose.onNode(choice).performClick()
    }

    private fun sendNames() {
        open()
        field.performClick()
        pick("change @run-stream", "run-stream.tsx")
        pick("as in #412", "#412")
        field.performTextInput("literal #412")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        waitFor(hasText("Send follow up"))
        compose.runOnIdle { app.cloud.prompts.finished(chat) }
        waitFor(hasText("literal #412", substring = true))
    }

    @Test
    fun flatHistoryKeepsBothMarksButLeavesTheLiteralAlone() {
        sendNames()
        val sent = prompts.single()
        compose.runOnIdle {
            app.cloud.say(chat, SampleMessages.person(sent.text, sent.id, "completed", retryText = sent.text))
        }
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("literal #412", substring = true))
        for (name in listOf("run-stream.tsx", "#412")) {
            compose.onAllNodesWithText(name, useUnmergedTree = true).assertCountEquals(1)
        }
    }

    @Test
    fun thePillHoldsAWholeLineAtEachTextSize() {
        sendNames()
        for (scale in listOf(1f, 1.3f, 2f)) {
            compose.runOnIdle { app.fontScale = scale }
            compose.waitForIdle()
            Screenshots.save(compose.pictureWithDialogs(), "composer-060-scale-${(scale * 10).toInt()}")
            for (name in listOf("run-stream.tsx", "#412")) {
                val results = mutableListOf<TextLayoutResult>()
                val node = compose.onNodeWithText(name, useUnmergedTree = true)
                node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(results)) }
                val layout = results.single()
                val bottom = layout.getLineBottom(0)
                val height = node.fetchSemanticsNode().size.height
                assertTrue("label at $scale ends at $bottom in $height px", bottom <= height + 1)
            }
        }
    }

    @Test
    fun theSamePillsAfterReloadingTheChat() {
        open()
        field.performClick()
        pick("change @run-stream", "run-stream.tsx")
        pick("and @load", "loading/")
        pick("as in #412", "#412")
        pick("then /par", "parity")
        field.performTextInput("literal #412 and /parity.")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        val text = prompts.single().text
        assertTrue(text.contains("run-stream.tsx` and `"))
        assertTrue(text.endsWith("loading/` as in #412 then /parity literal #412 and /parity."))
        waitFor(hasText("Send follow up"))
        compose.runOnIdle { app.cloud.prompts.finished(chat) }
        checkNames()
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("literal #412", substring = true))
        checkNames()
        Screenshots.save(compose.pictureWithDialogs(), "composer-060-sent")

        // A second phone knows only the mentions that the server recorded.
        app.queue = SampleSends(SampleStore())
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("literal #412", substring = true))
        for (name in listOf("run-stream.tsx", "loading/")) {
            compose.onAllNodesWithText(name, useUnmergedTree = true).assertCountEquals(1)
        }
        for (name in listOf("#412", "Parity")) {
            compose.onAllNodesWithText(name, useUnmergedTree = true).assertCountEquals(0)
        }
    }

    private fun checkNames() {
        for (name in listOf("run-stream.tsx", "loading/", "#412", "Parity")) {
            compose.onAllNodesWithText(name, useUnmergedTree = true).assertCountEquals(1)
        }
    }
}
