package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** A form with more fields than a small phone shows of it at once. */
@RunWith(AndroidJUnit4::class)
class ToolFormSmallPhoneTest : AboveFlow() {
    private val wrong = compose.onNodeWithText("This can’t be sent")
    private val send = compose.onNodeWithText("Send")

    init {
        app.screenSize = DpSize(360.dp, 640.dp)
    }

    private fun ask() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        val fields =
            (1..FIELDS).joinToString(",") {
                """
                {"id":"url$it","prompt":"Link $it","options":[],"multiSelect":false,"allowOther":true,
                "preserveFreeText":true,"defaultFreeText":"https://example.org",
                "mcpField":{"label":"Link $it","type":"string","format":"uri"}}
                """
            }
        val frame = """
            {"type":"AGENT_QUESTION_REQUEST","questionId":"issue","request":{
            "sessionId":"s","questionId":"issue","nativeRequestId":"f","toolCallId":"mcp-elicitation:f",
            "source":"native_rpc","blocking":true,"allowDecline":true,"questions":[$fields],
            "mcpForm":{"server":"Linear","host":"linear.app","message":"Fill in the issue"}}}
        """
        compose.runOnIdle { app.cloud.ask(chat, WireJson.parseToJsonElement(frame).jsonObject) }
        waitFor(hasText("Fill in the issue"))
        compose.mainClock.advanceTimeBy(700)
    }

    private fun makeWrong(number: Int) {
        val field = compose.onAllNodes(hasSetTextAction() and hasText("https://example.org"))[number - 1]
        field.performScrollTo()
        field.performTextReplacement(WRONG)
        compose.waitForIdle()
    }

    private fun keyboard(height: Dp) {
        app.keyboard = height
        compose.waitForIdle()
    }

    /** All of it, and not under the edge that fades. */
    private fun see(name: String) {
        Screenshots.save(compose.pictureWithDialogs(), "form-wrong-$name")
        val inForm = hasScrollAction() and hasAnyDescendant(hasText("Fill in the issue"))
        val end = compose.onNode(inForm).getBoundsInRoot().bottom
        for (part in listOf(wrong, compose.onNode(hasText(WRONG) and hasAnyAncestor(inForm)))) {
            part.assertIsDisplayed()
            val place = part.getUnclippedBoundsInRoot()
            assertEquals("$place", part.getBoundsInRoot(), place)
            assertTrue("$place ends before $end", place.bottom <= end - 32.dp)
        }
    }

    @Test
    fun whatIsWrongStandsAboveTheFadingEdge() {
        ask()
        makeWrong(5)
        send.performClick()
        see("middle")
    }

    @Test
    fun whatIsWrongStaysInSightWhenTheKeyboardComes() {
        ask()
        makeWrong(5)
        send.performClick()
        keyboard(281.dp)
        see("keyboard-comes")
    }

    @Test
    fun whatIsWrongComesIntoSightAboveTheKeyboard() {
        ask()
        makeWrong(5)
        keyboard(281.dp)
        send.performClick()
        see("keyboard")
    }

    @Test
    fun inTheLargestTypeWhatIsWrongComesBackIntoSight() {
        app.fontScale = 2f
        ask()
        makeWrong(5)
        // The buttons stand below the last field here.
        send.performScrollTo().performClick()
        see("largest")
    }

    private companion object {
        const val FIELDS = 8
        const val WRONG = "https://example.org:bad"
    }
}
