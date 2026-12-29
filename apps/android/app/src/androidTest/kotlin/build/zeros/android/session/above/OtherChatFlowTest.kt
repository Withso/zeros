package build.zeros.android.session.above

import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.pressBack
import build.zeros.android.session.workspace.pictureWithDialogs
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OtherChatFlowTest : AboveFlow() {
    @Test
    fun theSearchResultFitsAboveAddWithTheKeyboardOpen() {
        open()
        press("Add photos or files")
        compose.onAllNodesWithText("Another chat", useUnmergedTree = true)[0].performClick()
        waitFor(hasText("This workspace"))
        val search = compose.onNode(hasSetTextAction())
        search.performClick()
        app.keyboard = 344.dp
        search.performTextInput("docs")
        waitUntilGone(hasText("This workspace"))
        waitFor(hasText("Docs cleanup"))
        val result = compose.onNodeWithText("Docs cleanup").fetchSemanticsNode().boundsInRoot
        val button = compose.onNodeWithText("Add 1 chat").fetchSemanticsNode().boundsInRoot
        assertTrue("Search result $result overlaps Add $button", result.bottom <= button.top)
        selectFilteredChat("Docs cleanup")
    }

    @Test
    fun readAnotherWorkspaceAndComeBackWithTheDraft() {
        open()
        write("read this one")
        press("Add photos or files")
        compose.onAllNodesWithText("Another chat", useUnmergedTree = true)[0].performClick()
        waitFor(hasText("This workspace"))
        waitFor(hasText("Docs cleanup"))
        val easing = compose.onNodeWithText("Easing on the desktop")
        easing.performClick()
        compose.waitForIdle()
        Screenshots.save(compose.pictureWithDialogs(), "composer-021-chats")
        easing.performClick()
        compose.onAllNodes(hasSetTextAction()).let { it[it.fetchSemanticsNodes().lastIndex] }.performTextInput("docs")
        selectFilteredChat("Docs cleanup")
        compose.onNodeWithText("Docs cleanup").performClick()
        waitFor(hasText("remove the pages that nothing links to"))
        compose.pressBack()
        waitFor(hasText("read this one"))
        field.assertTextContains("read this one")
        waitFor(hasText("Docs cleanup"))
        assertFalse(app.cloud.isConnected(app.cloud.asleep))
        assertTrue(prompts.isEmpty())

        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        waitFor(hasText("Send follow up"))
        compose.runOnIdle { app.cloud.prompts.finished(chat) }
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Docs cleanup"))
        compose.onNodeWithText("Docs cleanup").performClick()
        waitFor(hasText("remove the pages that nothing links to"))
        compose.pressBack()
        waitFor(hasText("read this one"))
        assertFalse(app.cloud.isConnected(app.cloud.asleep))
    }
}
