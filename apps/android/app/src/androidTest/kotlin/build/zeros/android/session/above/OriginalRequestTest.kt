package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class OriginalRequestTest : AboveFlow() {
    private val files =
        WireJson.parseToJsonElement(
            """[{"name":"draft.txt","kind":"file","size":312,"mimeType":"text/plain","diskPath":".context/draft.txt"}]""",
        )

    private fun openPage(
        known: Boolean = true,
        start: SampleMessage = SampleMessages.person("Review the draft", "first", "failed", attachments = files),
    ) {
        // Only the indexed range arrived. The live window and the previous page are unavailable.
        val window = app.cloud.operations.getValue("messages.window")
        app.cloud.operations["messages.window"] = { ws, body ->
            if (body["limit"].toString() != "1") throw SampleRefusal(403, "forbidden")
            window(ws, body)
        }
        val route = "POST /v1/cloud-v2/workspaces/{id}/history"
        val reply = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = {
            if (it.body.text("op") == "messages.range") {
                val params = it.body.getValue("params").jsonObject
                if (params["fromIndex"].toString() == "0" && params["toIndex"].toString() != "1") {
                    kotlinx.coroutines.awaitCancellation()
                }
            }
            reply(it)
        }
        val follow = SampleMessages.person("Include the tests", "extra", joins = if (known) "first" else "unknown")
        val steps = List(398) { SampleMessages.reading("Test$it.kt") }
        app.cloud.say(chat, start, follow, *steps.toTypedArray(), SampleMessages.failure("first", null))
        open()
        waitFor(hasText("Include the tests"))
        compose.mainClock.advanceTimeBy(1500)
    }

    @Test
    fun retryUsesTheOpeningWithItsFile() {
        openPage()
        compose.onNodeWithText("Try again").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-116-opening")
        press("Try again")
        app.waitUntil { prompts.isNotEmpty() }
        val sent = prompts.single()
        assertEquals(true, sent.text.endsWith("Review the draft"))
        assertEquals(false, "Include the tests" in sent.text)
        assertEquals("Continue", sent.shown)
        assertEquals(files, sent.attachments)
    }

    @Test
    fun editChangesTheOriginalOnlyOnSend() {
        openPage()
        compose.onNodeWithText("Include the tests").performTouchInput { longClick() }
        compose.onNodeWithText("Edit and send again").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "session-025-opening")
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        field.assertTextContains("Review the draft")
        assertEquals(0, prompts.size)
        Screenshots.save(compose.pictureWithDialogs(), "session-027-opening")
        field.performTextReplacement("Review both")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        val cut = app.cloud.frames.single { it.text("op") == "messages.truncateFrom" }
        assertEquals("first", cut.getValue("params").jsonObject.text("fromMsgId"))
        assertEquals(false, "expectedRevision" in cut.getValue("params").jsonObject)
        assertEquals(false, "expectedHistory" in cut.getValue("params").jsonObject)
        assertEquals("Review both", prompts.single().text)
        assertEquals(true, ".context/draft.txt" in prompts.single().attachments.toString())
    }

    private fun edit() {
        compose.onNodeWithText("Include the tests").performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
    }

    @Test
    fun anArrivalAfterTheFirstReadKeepsBothMessages() {
        openPage()
        edit()
        field.performTextReplacement("Review both")
        val route = "POST /v1/cloud-v2/workspaces/{id}/history"
        val read = app.cloud.routes.getValue(route)
        var arrived = false
        app.cloud.routes[route] = { request ->
            val reply = read(request)
            if (!arrived && request.body.text("op") == "messages.range" &&
                request.body
                    .getValue("params")
                    .jsonObject["toIndex"]
                    .toString() == "1"
            ) {
                arrived = true
                app.cloud.say(chat, SampleMessages.person("Written on Mac", "mac"))
            }
            reply
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4000)
        assertEquals(true, arrived)
        assertEquals(0, app.cloud.frames.count { it.text("op") == "messages.truncateFrom" })
        assertEquals(0, prompts.size)
        assertEquals(true, "Written on Mac" in chat.range(0, 500).toString())
        field.assertTextContains("Review both")
        compose.onNodeWithText("Chat changed since editing began").assertIsDisplayed()
        compose.onNodeWithText("Edit").assertDoesNotExist()
    }

    @Test
    fun bothListsContributeTheirFilesOnlyOnce() {
        val parts =
            WireJson.parseToJsonElement(
                """
            [{"type":"text","text":"Review the draft"},
            {"type":"attachment","name":"image.png","kind":"image","mimeType":"image/png",
            "diskPath":".context/image.png","attachmentId":"pic"},
            {"type":"attachment","name":"image.png","kind":"image","mimeType":"image/png",
            "diskPath":".context/image.png","attachmentId":"pic"}]
            """,
            )
        openPage(
            start = SampleMessages.person("Review the draft", "first", "failed", attachments = files, segments = parts),
        )
        edit()
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(
            listOf("draft.txt", "image.png"),
            prompts.single().attachments!!.jsonArray.map {
                it.jsonObject.text("name")
            },
        )
    }

    @Test
    fun editingAContinuationRecoversTheRequest() {
        val retry =
            "Continue the interrupted request below. Check the current state and preserve completed work; " +
                "do not repeat completed actions.\n\nOriginal request:\nReview the draft"
        openPage(start = SampleMessages.person("Continue", "first", "failed", retryText = retry))
        edit()
        field.assertTextContains("Review the draft")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Review the draft", prompts.single().text)
    }

    @Test
    fun removedFollowUpDisappearsBeforeHistoryReturns() {
        openPage()
        edit()
        field.performTextReplacement("Review both")
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            app.cloud.holdHistory = true
            cut(ws, body)
        }
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        compose.mainClock.advanceTimeBy(2000)
        compose.onNodeWithText("Review both").assertExists()
        compose.onNodeWithText("Include the tests").assertDoesNotExist()
    }

    private val cuts get() =
        app.cloud.frames
            .filter { it.text("op") == "messages.truncateFrom" }
            .map { it.getValue("params").jsonObject }

    private fun guardedEdit() {
        workspace.supportsCutRevision = true
        app.cloud.say(chat, SampleMessages.person("Review the draft", "first"), SampleMessages.agent("Started", "end"))
        open()
        waitFor(hasText("Review the draft"))
        compose.onNodeWithText("Review the draft").performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        field.performTextReplacement("Review both")
    }

    @Test
    fun anotherWriterInsideTheCutKeepsBothMessages() {
        guardedEdit()
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            app.cloud.say(chat, SampleMessages.person("Written on Mac", "mac"))
            cut(ws, body)
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4000)
        assertEquals(1, cuts.size)
        assertEquals(true, "Written on Mac" in chat.range(0, 500).toString())
        assertEquals(0, prompts.size)
        field.assertTextContains("Review both")
        compose.onNodeWithText("Chat changed since editing began").assertIsDisplayed()
    }

    @Test
    fun aReplacementWithTheSameLastIdAfterEditingStillChangesHistory() {
        app.cloud.say(chat, SampleMessages.person("Old draft", "older"))
        chat.takeOut("older")
        guardedEdit()
        compose.runOnIdle {
            chat.takeOut("end")
            app.cloud.say(chat, SampleMessages.agent("Replaced", "end"))
        }
        waitFor(hasText("Replaced"))
        press("Send")
        compose.mainClock.advanceTimeBy(4000)
        val history = cuts.single().getValue("expectedHistory").jsonObject
        assertEquals("1", history["revision"].toString())
        assertEquals("end", history.text("lastMsgId"))
        assertEquals(0, prompts.size)
        field.assertTextContains("Review both")
    }

    @Test
    fun growingTheLastRowKeepsTheGuardValid() {
        guardedEdit()
        compose.runOnIdle { app.cloud.say(chat, SampleMessages.agent("Finished", "end")) }
        waitFor(hasText("Finished"))
        press("Send")
        compose.mainClock.advanceTimeBy(4000)
        assertEquals(1, cuts.size)
        val history = cuts.single().getValue("expectedHistory").jsonObject
        assertEquals("end", history.text("lastMsgId"))
        assertEquals("0", history["revision"].toString())
        assertEquals(false, "expectedRevision" in cuts.single())
        assertEquals("Review both", prompts.single().text)
    }

    @Test
    fun aRepeatedCutOfAnAbsentTargetKeepsLaterRows() {
        guardedEdit()
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            chat.takeOut("first")
            app.cloud.say(chat, SampleMessages.person("Other words", "later"))
            cut(ws, body)
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4000)
        assertEquals(true, "expectedHistory" in cuts.single())
        assertEquals(true, "Other words" in chat.range(0, 500).toString())
        assertEquals("Review both", prompts.single().text)
    }

    @Test
    fun unsupportedGuardDoesNotCutOverAnInterveningMessage() {
        guardedEdit()
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            if ("expectedHistory" in body) {
                app.cloud.say(chat, SampleMessages.person("Written on Mac", "mac"))
                throw SampleRefusal(400, "CLOUD_V2_UNSUPPORTED")
            }
            cut(ws, body)
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4000)
        assertEquals(listOf(true), cuts.map { "expectedHistory" in it })
        assertEquals(0, prompts.size)
        field.assertTextContains("Review both")
    }

    @Test
    fun onlyAnUnsupportedGuardFallsBackAfterReadingAgain() {
        guardedEdit()
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            if ("expectedHistory" in body) throw SampleRefusal(400, "CLOUD_V2_UNSUPPORTED")
            cut(ws, body)
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4000)
        assertEquals(listOf(true, false), cuts.map { "expectedHistory" in it })
        assertEquals("Review both", prompts.single().text)
    }

    @Test
    fun aMissingRequestCannotBeReplacedByTheFollowUp() {
        openPage(known = false)
        compose.onNodeWithText("Try again").assertDoesNotExist()
        compose.onNodeWithText("Include the tests").performTouchInput { longClick() }
        waitFor(hasText("Copy"))
        compose.onNodeWithText("Edit and send again").assertDoesNotExist()
        assertEquals(0, prompts.size)
    }
}
