package build.zeros.android.session.above

import android.text.format.DateFormat
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.hasFeature
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.home.AccountPlace
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.time.OffsetTime

@RunWith(AndroidJUnit4::class)
class ToolFormFlowTest : AboveFlow() {
    override val restoration =
        androidx.compose.ui.test.junit4
            .StateRestorationTester(compose)
    private val answers get() = app.cloud.frames.filter { it.text("type") == "AGENT_QUESTION_RESPONSE" }

    private fun ask(fields: String) {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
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

    private fun sendForm(): List<String?> {
        compose.onAllNodes(hasText("Send"))[0].performClick()
        app.waitUntil { answers.isNotEmpty() }
        return answers
            .single()
            .getValue("response")
            .jsonObject
            .getValue("outcome")
            .jsonObject
            .getValue("answers")
            .jsonArray
            .map { it.jsonObject.text("freeText") }
    }

    /** With its month and year, because the time a chat began can have a 29 too. */
    private fun pickTheLeapDay() = compose.onNode(hasText("February 29, 2028", substring = true)).performClick()

    /** The form scrolls to it, and a busy phone needs a moment for that. */
    private fun seeWhatIsWrong() {
        val wrong = compose.onNodeWithText("This can’t be sent")
        app.waitUntil { wrong.isDisplayed() }
    }

    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "session-050-$name")

    private fun checkTime(value: String): SemanticsNodeInteraction {
        val offset = OffsetTime.parse(value).offset
        val clock = if (DateFormat.is24HourFormat(compose.activity)) "09:15" else "9:15 AM"
        val suffix =
            if (offset == OffsetTime.now().offset) {
                ""
            } else if (value.endsWith("Z")) {
                " +00:00"
            } else {
                " +05:30"
            }
        val shown = clock + suffix
        compose.onNodeWithContentDescription("Time, $shown").assertIsDisplayed()
        return compose.onNodeWithText(shown).assertIsDisplayed()
    }

    @Test
    fun calendarAndClockKeepTheChosenDayAndOffset() {
        ask(
            """
            {"id":"due","prompt":"Due date","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"defaultFreeText":"2028-02-28",
            "mcpField":{"label":"Due date","type":"string","format":"date"}},
            {"id":"at","prompt":"Time","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"defaultFreeText":"09:15:00+05:30",
            "mcpField":{"label":"Time","type":"string","format":"time"}}
        """,
        )
        assertEquals(
            true,
            app.cloud
                .links(workspace)
                .single()
                .request
                .hasFeature("mcp-form-fields-v1"),
        )
        save("values")
        compose.onNodeWithContentDescription("Due date, Feb 28, 2028").assertIsDisplayed()
        press("Feb 28, 2028")
        save("calendar")
        pickTheLeapDay()
        press("OK")
        checkTime("09:15:00+05:30").performClick()
        save("clock")
        compose.onNodeWithText("OK").assertIsDisplayed()
        press("OK")
        assertEquals(listOf("2028-02-29", "09:15:00+05:30"), sendForm())
    }

    @Test
    fun pendingDaySurvivesRecreation() {
        ask(
            """
            {"id":"due","prompt":"Due date","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"defaultFreeText":"2028-02-28",
            "mcpField":{"label":"Due date","type":"string","format":"date"}}
            """,
        )
        press("Feb 28, 2028")
        pickTheLeapDay()
        restoration.emulateSavedInstanceStateRestore()
        waitFor(hasText("Fill in the issue"))
        press("OK")
        compose.onNodeWithText("Feb 29, 2028").assertIsDisplayed()
        assertEquals(listOf("2028-02-29"), sendForm())
    }

    private fun time(
        value: String,
        minimum: Int,
    ) {
        ask(
            """
            {"id":"at","prompt":"Time","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"defaultFreeText":"$value",
            "mcpField":{"label":"Time","type":"string","format":"time","minLength":$minimum}}
            """,
        )
        checkTime(value).performClick()
        press("OK")
    }

    @Test
    fun confirmationPreservesPrecision() {
        time("09:15:47.125+05:30", 8)
        assertEquals(listOf("09:15:47.125+05:30"), sendForm())
    }

    @Test
    fun confirmationKeepsTheTimeLongEnoughToSend() {
        time("09:15:59.123Z", 13)
        checkTime("09:15:59.123Z")
        assertEquals(listOf("09:15:59.123Z"), sendForm())
    }

    @Test
    fun aTimeOutsideTheLimitsSaysSoAtTheField() {
        time("09:15:00Z", 14)
        seeWhatIsWrong()
        assertEquals(0, answers.size)
    }

    @Test
    fun changingTheToolReturnsOnlyTheOrdinaryWordsOnce() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }

        fun request(host: String) {
            val frame = """
                {"type":"AGENT_QUESTION_REQUEST","questionId":"issue","request":{
                "sessionId":"s","questionId":"issue","nativeRequestId":"f","toolCallId":"mcp-elicitation:f",
                "source":"native_rpc","blocking":true,"allowDecline":true,"questions":[
                {"id":"title","prompt":"Title","options":[],"multiSelect":false,"allowOther":true,
                "preserveFreeText":true,"mcpField":{"label":"Title","type":"string"}},
                {"id":"code","prompt":"Code","options":[],"multiSelect":false,"allowOther":true,
                "secret":true,"preserveFreeText":true,"mcpField":{"label":"Code","type":"string"}}],
                "mcpForm":{"server":"Tracker","host":"$host","message":"File the issue"}}}
            """
            compose.runOnIdle { app.cloud.ask(chat, WireJson.parseToJsonElement(frame).jsonObject) }
            waitFor(hasText("File the issue"))
            compose.mainClock.advanceTimeBy(700)
        }

        request("one.example")
        val fields = compose.onAllNodes(hasSetTextAction())
        fields[0].performTextReplacement("Crash on start")
        fields[1].performTextReplacement("Private value")
        app.closeKeyboard()
        request("two.example")
        request("two.example")
        compose.onNodeWithText("Required").assertIsDisplayed()
        compose.onNodeWithText("Key or password").assertIsDisplayed()
        press("Decline")
        waitUntilGone(hasText("File the issue"))
        field.assertTextContains("Crash on start")
        assertEquals(1, answers.size)
    }

    @Test
    fun onlyOrdinaryWordsReturnWithTheForm() {
        ask(
            """
            {"id":"title","prompt":"Title","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"mcpField":{"label":"Title","type":"string"}},
            {"id":"code","prompt":"Code","options":[],"multiSelect":false,"allowOther":true,
            "secret":true,"preserveFreeText":true,"mcpField":{"label":"Code","type":"string"}}
            """,
        )
        val fields = compose.onAllNodes(hasSetTextAction())
        fields[0].performTextReplacement("Crash on start")
        fields[1].performTextReplacement("Private value")
        val exposesValue =
            SemanticsMatcher("exposes hidden input") { node ->
                node.config.any { "Private value" in it.value.toString() }
            }
        compose.onAllNodes(exposesValue, useUnmergedTree = true).assertCountEquals(0)
        compose.onNodeWithContentDescription("Show the value").assertIsDisplayed()
        compose.waitForIdle()
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Fill in the issue"))
        compose.onNodeWithText("Crash on start").assertIsDisplayed()
        compose.onNodeWithText("Key or password").assertIsDisplayed()
        compose.onAllNodes(exposesValue, useUnmergedTree = true).assertCountEquals(0)
        assertEquals(0, answers.size)
        compose.mainClock.advanceTimeBy(700)
        fields[1].performTextReplacement("Private value")
        assertEquals(true, sendForm() == listOf("Crash on start", "Private value"))
        waitFor(hasText("Answered"))
        checkStoredAnswer()
        compose.onAllNodes(exposesValue, useUnmergedTree = true).assertCountEquals(0)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Answered"))
        checkStoredAnswer()
        compose.onAllNodes(exposesValue, useUnmergedTree = true).assertCountEquals(0)
    }

    private fun checkStoredAnswer() {
        val home = (app.home.place.value as AccountPlace.Inside).home
        val history = checkNotNull(home.chats.open(workspace.id, chat.id).displayed).messages
        assertEquals(true, history.any { "(secret answer hidden)" in it.payload })
        assertEquals(false, history.any { "Private value" in it.payload })
    }

    @Test
    fun clearingAnOptionalListOmitsIt() {
        ask(
            """
            {"id":"cats","prompt":"Cats","multiSelect":true,"allowOther":false,
            "options":[{"id":"value:0","label":"Cat A"},
            {"id":"__zeros_omit__","label":"Skip (optional)","exclusive":true}],
            "mcpField":{"label":"Cats","type":"array","minItems":1}}
            """,
        )
        compose.onNodeWithText("Cat A").performClick().performClick()
        compose.onAllNodes(hasText("Send"))[0].performClick()
        compose.onNodeWithText("This can’t be sent").assertDoesNotExist()
        app.waitUntil { answers.isNotEmpty() }
        assertEquals(true, "__zeros_omit__" in answers.single().toString())
    }

    @Test
    fun badPortStopsTheAnswer() {
        ask(
            """
            {"id":"url","prompt":"URL","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"mcpField":{"label":"URL","type":"string","format":"uri"}}
            """,
        )
        compose.onAllNodes(hasSetTextAction())[0].performTextReplacement("https://example.org:bad")
        compose.onAllNodes(hasText("Send"))[0].performClick()
        seeWhatIsWrong()
        assertEquals(0, answers.size)
    }

    @Test
    fun aLimitKeepsTheFormAndItsWords() {
        ask(
            """
            {"id":"title","prompt":"Title","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"mcpField":{"label":"Title","type":"string","minLength":3}},
            {"id":"due","prompt":"Due date","multiSelect":false,"allowOther":true,"preserveFreeText":true,
            "options":[{"id":"__zeros_omit__","label":"Skip (optional)","exclusive":true}],
            "mcpField":{"label":"Due date","type":"string","format":"date"}}
        """,
        )
        compose.onNodeWithText("Optional").assertIsDisplayed()
        val title = compose.onAllNodes(hasSetTextAction())[0]
        title.performTextReplacement("Hi")
        compose.onAllNodes(hasText("Send"))[0].performClick()
        seeWhatIsWrong()
        compose.onNodeWithText("Hi").assertIsDisplayed()
        assertEquals(0, answers.size)
        save("limit")
        title.performTextReplacement("Crash on start")
        save("form")
        assertEquals(listOf("Crash on start", null), sendForm())
    }

    @Test
    fun noHintLeavesTheOrdinaryTextField() {
        ask(
            """
            {"id":"due","prompt":"Due date","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"mcpField":{"label":"Due date"}}
        """,
        )
        compose.onAllNodes(hasSetTextAction())[0].performTextReplacement("Tomorrow")
        save("text")
        assertEquals(listOf("Tomorrow"), sendForm())
    }
}
