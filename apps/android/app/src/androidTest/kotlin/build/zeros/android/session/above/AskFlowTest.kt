package build.zeros.android.session.above

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.assertInk
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleSetup
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import build.zeros.design.ZerosColors
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AskFlowTest : AboveFlow() {
    private fun picture(vararg names: String) {
        compose.mainClock.advanceTimeBy(600)
        val suffix = if (app.fontScale == 2f) "-large" else ""
        val bitmap = compose.pictureWithDialogs()
        for (name in names) Screenshots.save(bitmap, "$name$suffix")
    }

    private fun row(text: String) = compose.onNode(hasText(text, substring = true) and hasClickAction())

    private fun checkTargets(vararg rows: SemanticsNodeInteraction) {
        val bounds =
            rows.map { row ->
                val node = row.fetchSemanticsNode()
                val area = node.touchBoundsInRoot
                assertTrue(area.height >= with(node.layoutInfo.density) { 48.dp.roundToPx() })
                area
            }
        for ((first, second) in bounds.zipWithNext()) assertTrue(first.bottom <= second.top)
    }

    @Test
    fun changeTheSelectionAndWriteInstead() = question()

    @Test
    fun writeInsteadAtLargeType() {
        app.fontScale = 2f
        question()
    }

    private fun question() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        val request = """
            {"type":"AGENT_QUESTION_REQUEST","questionId":"layout","request":{
            "sessionId":"execution-${chat.id}","executionId":"execution-${chat.id}","questionId":"layout",
            "toolCallId":"layout","source":"native_dialog","blocking":true,"questions":[
            {"id":"view","prompt":"Which view should open first?","multiSelect":false,"allowOther":true,
            "options":[{"id":"list","label":"List (Recommended)","description":"Scan every item"},
            {"id":"board","label":"Board","description":"Group items by status"},
            {"id":"calendar","label":"Calendar","description":"See due dates"}]}]}}
        """
        compose.runOnIdle {
            app.cloud.status(chat, LiveState.Waiting)
            app.cloud.ask(chat, WireJson.parseToJsonElement(request).jsonObject)
        }
        waitFor(hasText("Send answer"))
        picture("above-023", "clutter-006")
        compose.onNodeWithContentDescription("Skip the question").captureToImage().assertInk(ZerosColors.fg3)
        if (app.fontScale != 2f) checkTargets(row("List Recommended"), row("Board"), row("Calendar"))
        row("List Recommended").assertIsSelected()
        row("Board").performScrollTo().performClick().assertIsSelected()
        row("List Recommended").assertIsNotSelected()
        picture("card-choice")
        write("Keep the last view")
        app.keyboard = 281.dp
        waitUntilGone(hasText("Send answer"))
        picture("above-026")
        field.assertTextContains("Keep the last view")
        press("Send")
        app.waitUntil { app.cloud.frames.any { it.text("questionId") == "layout" } }
        assertTrue(
            "Keep the last view" in
                app.cloud.frames
                    .single { it.text("questionId") == "layout" }
                    .toString(),
        )
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun theFieldAsksForTheAnswerAlsoInPlan() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        field.performClick()
        press("Opus 5.6")
        press("Full access")
        press("Plan, Reads and plans, changes nothing")
        waitFor(hasText("What should the agent plan?"))
        val question = """
            {"type":"AGENT_QUESTION_REQUEST","questionId":"name","request":{
            "sessionId":"name","executionId":"name","questionId":"name","nativeRequestId":"name","toolCallId":"name",
            "source":"native_dialog","blocking":true,"questions":[
            {"id":"name","prompt":"Name the view","options":[],"allowOther":true,"multiSelect":false}]}}
        """
        compose.runOnIdle { app.cloud.ask(chat, WireJson.parseToJsonElement(question).jsonObject) }
        waitFor(hasText("Name the view"))
        waitFor(hasText("Your answer"))
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun replacingARequestReturnsTheUnsentAnswerAndIgnoresTheOldButton() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }

        fun ask(
            execution: String,
            prompt: String,
        ) {
            val frame = """
                {"type":"AGENT_QUESTION_REQUEST","questionId":"parts","request":{
                "sessionId":"$execution","executionId":"$execution","questionId":"parts",
                "nativeRequestId":"native-$execution","toolCallId":"parts",
                "source":"native_dialog","blocking":true,"questions":[
                {"id":"first","prompt":"$prompt","options":[],"allowOther":true,"multiSelect":false},
                {"id":"last","prompt":"Publish?","options":[{"id":"yes","label":"Publish"}],
                "allowOther":false,"multiSelect":false}]}}
            """
            app.cloud.ask(chat, WireJson.parseToJsonElement(frame).jsonObject)
        }
        compose.runOnIdle { ask("first", "Name the view") }
        waitFor(hasText("Your answer"))
        send("Upcoming")
        waitFor(hasText("Publish?"))
        compose.onNodeWithText("Publish").performClick()
        val old = row("Send answers").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
        val home = (app.home.place.value as AccountPlace.Inside).home
        compose.runOnIdle {
            ask("second", "Name the report")
            // Let the link update the desk before Compose detaches the old button on the next frame.
            compose.mainClock.scheduler.runCurrent()
            val front =
                home
                    .desk(workspace.id, chat.id)
                    .state.value.asks.waiting
                    .first()
            assertEquals("second", front.ask.executionId)
            old()
        }
        waitFor(hasText("Name the report"))
        compose.mainClock.advanceTimeBy(600)
        compose.waitForIdle()
        assertTrue(app.cloud.frames.none { it.text("type") == "AGENT_QUESTION_RESPONSE" })
        field.assertTextContains("Upcoming")
        assertTrue(prompts.isEmpty())
        press("Send")
        waitFor(hasText("Publish?"))
        press("Publish")
        val reply = "AGENT_QUESTION_RESPONSE"
        val accept = app.cloud.answers.getValue(reply)
        app.cloud.answers[reply] = { frame ->
            tell("AGENT_ERROR", to = frame) {
                put("code", "invalid-params")
                put("message", "This answer is not one of the requested choices.")
            }
        }
        press("Send answers")
        waitFor(hasText("Try again"))
        app.cloud.answers[reply] = accept
        press("Try again")
        waitUntilGone(hasText("Publish?"))
        val attempts = app.cloud.frames.filter { it.text("type") == reply }
        assertEquals(2, attempts.size)
        assertTrue(attempts.all { it.text("executionId") == "second" && it.text("nativeRequestId") == "native-second" })
        assertTrue(attempts.all { "Upcoming" in it.toString() && "yes" in it.toString() })
        val messages = checkNotNull(home.chats.open(workspace.id, chat.id).displayed).messages
        assertTrue(messages.any { "Name the report" in it.payload && "Upcoming" in it.payload })
        field.assertTextContains("")
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun editToolValues() = form()

    @Test
    fun editToolValuesAtLargeType() {
        app.fontScale = 2f
        form()
    }

    private fun form() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        val request = """
            {"type":"AGENT_QUESTION_REQUEST","questionId":"details","request":{
            "sessionId":"execution-${chat.id}","executionId":"execution-${chat.id}","questionId":"details",
            "toolCallId":"mcp-elicitation:details","source":"native_rpc","blocking":true,"allowDecline":true,
            "mcpForm":{"server":"Tracker"},"questions":[
            {"id":"team","prompt":"Team","multiSelect":false,"allowOther":false,"defaultOptionIds":["value:0"],
            "options":[{"id":"value:0","label":"Mobile"},{"id":"value:1","label":"Web"}],
            "mcpField":{"label":"Team","type":"string"}},
            {"id":"title","prompt":"Title","options":[],"multiSelect":false,"allowOther":true,
            "preserveFreeText":true,"defaultFreeText":"Keep the last view","mcpField":{"label":"Title","type":"string"}},
            {"id":"note","prompt":"Note","multiSelect":false,"allowOther":true,"preserveFreeText":true,
            "options":[{"id":"__zeros_omit__","label":"Skip (optional)","exclusive":true}],
            "mcpField":{"label":"Note","type":"string"}}]}}
        """
        compose.runOnIdle { app.cloud.ask(chat, WireJson.parseToJsonElement(request).jsonObject) }
        waitFor(hasText("Mobile"))
        picture("clutter-007")
        compose.onNodeWithContentDescription("Skip the form").captureToImage().assertInk(ZerosColors.fg3)
        val note =
            compose.onNode(
                hasSetTextAction() and SemanticsMatcher.expectValue(SemanticsProperties.HintText, "Note"),
            )
        note.performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Optional", useUnmergedTree = true).assertIsDisplayed()
        val title = compose.onNode(hasText("Keep the last view") and hasSetTextAction())
        if (app.fontScale != 2f) checkTargets(row("Mobile"), title, note)
        title.performScrollTo().performClick()
        title.performTextReplacement("Restore the view")
        app.keyboard = 281.dp
        compose.waitForIdle()
        row("Mobile").performScrollTo().assertIsDisplayed().performClick()
        waitFor(hasContentDescription("Web") or hasText("Web"))
        picture("card-form-menu")
        press("Web")
        waitFor(hasContentDescription("Team, Web"))
        compose.onNodeWithText("Restore the view").performScrollTo().assertIsDisplayed()
        picture("card-form-writing")
        val decline = compose.onNodeWithText("Decline")
        decline.assertIsDisplayed()
        assertTrue(decline.getUnclippedBoundsInRoot().top >= 0.dp)
        decline.performClick()
        app.waitUntil { app.cloud.frames.any { it.text("questionId") == "details" } }
        assertTrue(
            "declined" in
                app.cloud.frames
                    .single { it.text("questionId") == "details" }
                    .toString(),
        )
    }

    @Test
    fun aPickerKeepsTheDraftWhenAQuestionArrives() {
        open()
        write("compare with @run-stream")
        waitFor(hasText("run-stream.tsx"))
        play("question")
        compose.mainClock.advanceTimeBy(700)
        compose.onNodeWithText("Send answer").assertDoesNotExist()
        field.assertTextContains("compare with @run-stream")
        field.performTextReplacement("compare later")
        waitFor(hasText("Which loader should a working row show?"))
        app.closeKeyboard()
        press("Skip the question")
        waitUntilGone(hasText("Send answer"))
        field.assertTextContains("compare later")
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun theCommandGoesFirstAndTheQuestionReturns() {
        open()
        play("approval")
        waitFor(hasText("Deny"))
        play("question")
        waitFor(hasText("1 of 2"))
        compose.onNodeWithText("Send answer").assertDoesNotExist()
        picture("card-two")
        press("Deny")
        waitFor(hasText("Send answer"))
        compose.onNodeWithText("1 of 2").assertDoesNotExist()
        assertEquals(1, app.cloud.frames.count { it.text("type") == "AGENT_PERMISSION_RESPONSE" })
        assertTrue(app.cloud.frames.none { it.text("type") == "AGENT_QUESTION_RESPONSE" })
    }

    @Test
    fun aCommandAndAPlanCanBothBeRejected() = decisions()

    @Test
    fun rejectAtLargeType() {
        app.fontScale = 2f
        decisions()
    }

    private fun decisions() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        val command = """
            {"type":"AGENT_PERMISSION_REQUEST","permissionId":"test","actingUserId":"${SampleAccount.ID}",
            "request":{"sessionId":"execution-${chat.id}","executionId":"execution-${chat.id}",
            "toolCall":{"toolCallId":"test","title":"Bash","kind":"execute","status":"pending",
            "rawInput":{"command":"pnpm test","description":"Run the tests"}},
            "options":[{"optionId":"allow_once","name":"Allow once","kind":"allow_once"},
            {"optionId":"allow_always","name":"Allow for this chat","kind":"allow_always"},
            {"optionId":"reject_once","name":"Deny","kind":"reject_once"}]}}
        """
        compose.runOnIdle {
            app.cloud.status(chat, LiveState.Waiting)
            app.cloud.ask(chat, WireJson.parseToJsonElement(command).jsonObject)
        }
        waitFor(hasContentDescription("More choices"))
        picture("above-024")
        press("Deny")
        waitUntilGone(hasText("Deny"))
        play("plan")
        waitFor(hasText("Reject"))
        picture("above-025")
        compose.onNodeWithText("Say what to change").assertIsDisplayed()
        if (app.fontScale != 2f) {
            press("More")
            waitFor(hasText("Close chat"))
            waitUntilGone(hasText("Say what to change"))
            compose.pressBack()
            waitFor(hasText("Say what to change"))
        }
        press("Reject")
        waitUntilGone(hasText("Reject"))
        waitFor(hasText("Send follow up"))
        compose.onNodeWithText("Say what to change").assertDoesNotExist()
        val replies = app.cloud.frames.filter { it.text("type") == "AGENT_PERMISSION_RESPONSE" }
        assertEquals(2, replies.size)
        assertTrue(replies.all { "reject_once" in it.toString() })
    }

    @Test
    fun aFailureKeepsBothWaitingMessages() {
        open()
        send("Check the list")
        app.waitUntil { chat.state == LiveState.Working }
        send("Also check the board")
        send("Check dates")
        app.closeKeyboard()
        waitFor(hasText("2 queued"))
        press("Stop the agent")
        waitFor(hasText("Paused after Stop"))
        compose.runOnIdle { app.cloud.say(chat, SampleMessages.person("Read the list", "later", "failed")) }
        waitFor(hasText("The agent stopped"))
        compose.onNodeWithText("2 messages wait").assertIsDisplayed()
        compose.onNodeWithText("2 queued").assertDoesNotExist()
        picture("above-019")
        compose.runOnIdle { app.fontScale = 2f }
        picture("above-019")
        press("2 messages wait")
        waitFor(hasText("Also check the board"))
        compose.onNodeWithText("Check dates").assertIsDisplayed()
    }

    @Test
    fun acknowledgeTheRebuildBeforeRetryingSetup() = recovery()

    @Test
    fun recoveryAtLargeType() {
        app.fontScale = 2f
        recovery()
    }

    private fun recovery() {
        workspace.fields["lostWork"] =
            buildJsonObject {
                put("restored", "none")
                put("stoppedAt", "2026-05-01T12:00:00Z")
            }
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/lost-work/dismiss"] = {
            workspace.fields.remove("lostWork")
            buildJsonObject { put("workspace", workspace.document()) }
        }
        val setup = app.cloud.setup
        setup.supportsRerun = true
        setup.begin(workspace)
        setup.end(workspace, SampleSetup.State.Failed, exitCode = 1)
        open()
        waitFor(hasText("Some work was lost"))
        picture("above-021")
        compose.onNodeWithText("The workspace was rebuilt.", substring = true).assertIsDisplayed()
        compose.onNodeWithText("The setup failed").assertDoesNotExist()
        press("Got it")
        app.waitUntil { "lostWork" !in workspace.fields }
        waitFor(hasText("The setup failed"))
        picture("above-022")
        compose.onNodeWithText("Show").assertIsDisplayed()
        press("Try again")
        waitFor(hasText("Setup"))
        assertEquals(1, setup.reran.size)
    }
}
