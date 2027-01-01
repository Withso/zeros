package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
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
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException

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
            if (body["maxBytes"].toString() != "65536") throw SampleRefusal(403, "forbidden")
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
        waitFor(hasText("Editing queued message"))
        compose.onNodeWithText("Chat changed since editing began").assertIsDisplayed()
        compose.onNodeWithText("Edit").assertDoesNotExist()
        Screenshots.save(compose.pictureWithDialogs(), "edit-history-changed")
        assertEquals(true, arrived)
        assertEquals(0, app.cloud.frames.count { it.text("op") == "messages.truncateFrom" })
        assertEquals(0, prompts.size)
        val saved = chat.range(0, 500).toString()
        assertEquals(true, "Review the draft" in saved)
        assertEquals(true, "Written on Mac" in saved)
        field.assertTextContains("Review both")
        press("Stop changing")
        compose.onNodeWithText("Try again").assertIsDisplayed()
        compose.onNodeWithText("1 message waits").assertIsDisplayed()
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
        waitFor(hasText("Review both") and !hasSetTextAction())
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
    fun anAgentAndToolAfterEditDoNotChangeTheRequest() {
        guardedEdit()
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            app.cloud.say(chat, SampleMessages.agent("Checking"), SampleMessages.reading("draft.txt"))
            cut(ws, body)
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4_000)
        assertEquals(
            "end",
            cuts
                .single()
                .getValue("expectedHistory")
                .jsonObject
                .text("lastMsgId"),
        )
        assertEquals("Review both", prompts.single().text)
    }

    @Test
    fun anotherPersonBetweenAgentRowsKeepsTheEditInTheField() {
        guardedEdit()
        compose.runOnIdle {
            app.cloud.say(
                chat,
                SampleMessages.agent("Checking"),
                SampleMessages.person("Written on Mac", "mac"),
                SampleMessages.agent("Reading"),
            )
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4_000)
        assertEquals(0, cuts.size)
        assertEquals(0, prompts.size)
        field.assertTextContains("Review both")
        compose.onNodeWithText("Chat changed since editing began").assertIsDisplayed()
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

    private fun anotherSend(id: String) {
        app.cloud.prompts.take(
            workspace,
            buildJsonObject {
                put("chatId", chat.id)
                put("userMessageId", id)
                putJsonArray("prompt") {
                    addJsonObject {
                        put("type", "text")
                        put("text", "Other send $id")
                    }
                }
            },
        )
    }

    private fun earlierSends() {
        repeat(3) {
            anotherSend("previous-$it")
            app.cloud.prompts.finished(chat)
            app.cloud.status(chat, LiveState.Idle)
        }
    }

    @Test
    fun threeEarlierSendsAndARewriteArePartOfTheEdit() {
        earlierSends()
        app.cloud.say(chat, SampleMessages.person("Other words", "previous-2"))
        guardedEdit()
        press("Send")
        compose.mainClock.advanceTimeBy(5_000)
        assertEquals(4, prompts.size)
        val guard = cuts.single().getValue("expectedHistory").jsonObject
        assertEquals("1", guard["userRevision"].toString())
        assertEquals("\"3\"", guard["sequence"].toString())
        assertEquals("Review both", prompts.last().text)
    }

    @Test
    fun anAcceptedMessageWithoutARowCannotBeStoppedByTheEdit() {
        earlierSends()
        guardedEdit()
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            if (prompts.size == 3) {
                app.cloud.holdHistory = true
                anotherSend("elsewhere")
                app.cloud.holdHistory = false
            }
            cut(ws, body)
        }
        press("Send")
        compose.mainClock.advanceTimeBy(4_000)
        compose.onNodeWithText("Chat changed since editing began").assertIsDisplayed()
        field.assertTextContains("Review both")
        assertEquals(4, prompts.size)
        assertEquals(false, prompts.last().cancelRequested)
        press("Save")
        compose.mainClock.advanceTimeBy(5_000)
        assertEquals(5, prompts.size)
        assertEquals(listOf("3", "4"), cuts.map { it.getValue("expectedHistory").jsonObject.text("sequence") })
        assertEquals("Review both", prompts.last().text)
    }

    @Test
    fun aRewriteAfterEditChangesOnlyTheUserRevision() {
        guardedEdit()
        compose.runOnIdle { app.cloud.say(chat, SampleMessages.person("Rewritten", "first")) }
        waitFor(hasText("Rewritten"))
        press("Send")
        compose.mainClock.advanceTimeBy(4_000)
        compose.onNodeWithText("Chat changed since editing began").assertIsDisplayed()
        field.assertTextContains("Review both")
        press("Save")
        compose.mainClock.advanceTimeBy(4_000)
        assertEquals(1, prompts.size)
        assertEquals(
            listOf("0", "1"),
            cuts.map { it.getValue("expectedHistory").jsonObject["userRevision"].toString() },
        )
        assertEquals("Review both", prompts.single().text)
    }

    @Test
    fun anOwnSteerAlreadyLeavingCanArriveWhileEditing() {
        workspace.supportsCutRevision = true
        open()
        send("Review the draft")
        app.closeKeyboard()
        app.waitUntil { prompts.size == 1 }
        val route = "POST /v1/cloud-v2/workspaces/{id}/prompts"
        val post = app.cloud.routes.getValue(route)
        val release = CompletableDeferred<Unit>()
        val started = CompletableDeferred<Unit>()
        app.cloud.routes[route] = {
            started.complete(Unit)
            release.await()
            if (prompts.size == 1) {
                app.cloud.say(chat, SampleMessages.agent("Checking"))
                post(
                    it,
                ).also { app.cloud.say(chat, SampleMessages.reading("draft.txt"), SampleMessages.agent("Reading")) }
            } else {
                post(it)
            }
        }
        send("Include the tests")
        app.closeKeyboard()
        press("1 queued")
        press("More for this message")
        press("Send now")
        app.waitUntil { started.isCompleted }
        compose.onNodeWithText("Review the draft").performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        field.performTextReplacement("Review both")
        press("Send")
        release.complete(Unit)
        compose.mainClock.advanceTimeBy(5_000)
        assertEquals(3, prompts.size)
        val guard = cuts.single().getValue("expectedHistory").jsonObject
        assertEquals("2", guard.text("sequence"))
        assertEquals(prompts[1].id, guard.text("lastMsgId"))
        assertEquals("Review both", prompts.last().text)
    }

    @Test
    fun anEditWithoutReceiptsMatchesThemToTheRowsOnScreenWhenOnlineAgain() {
        earlierSends()
        val route = "GET /v1/cloud-v2/workspaces/{id}/prompts"
        val list = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { throw IOException("Offline") }
        guardedEdit()
        assertEquals(true, app.cloud.requests.any { it.route == route })
        app.cloud.routes[route] = list
        press("Send")
        compose.mainClock.advanceTimeBy(4_000)
        assertEquals(
            "3",
            cuts
                .single()
                .getValue("expectedHistory")
                .jsonObject
                .text("sequence"),
        )
        assertEquals("Review both", prompts.last().text)
    }

    @Test
    fun aWaitingEditKeepsItsSequenceWhenThePhoneRestarts() {
        earlierSends()
        guardedEdit()
        compose.runOnIdle { app.cloud.isOnline = false }
        press("Send")
        app.resetPhone()
        app.cloud.holdHistory = true
        anotherSend("elsewhere")
        app.cloud.holdHistory = false
        app.cloud.isOnline = true
        waitFor(hasText(workspace.name))
        open()
        compose.mainClock.advanceTimeBy(4_000)
        compose.onNodeWithText("Chat changed since editing began").assertIsDisplayed()
        field.assertTextContains("Review both")
        assertEquals(4, prompts.size)
        assertEquals(false, prompts.last().cancelRequested)
        assertEquals(0, cuts.size)
    }

    @Test
    fun aLostCutReplyReusesTheGuardAndChangesOnlyTheRequestId() = lostCutReply(false)

    @Test
    fun aStopAfterALostCutReplyStillPausesTheReplacement() = lostCutReply(true)

    private fun lostCutReply(stopped: Boolean) {
        earlierSends()
        guardedEdit()
        val cut = app.cloud.operations.getValue("messages.truncateFrom")
        app.cloud.operations["messages.truncateFrom"] = { ws, body ->
            cut(ws, body).also {
                if (cuts.size == 1) {
                    app.cloud.isOnline = false
                }
            }
        }
        press("Send")
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(false, app.cloud.isOnline)
        if (stopped) app.cloud.prompts.stop(chat)
        app.cloud.isOnline = true
        compose.mainClock.advanceTimeBy(5_000)
        if (stopped) {
            waitFor(hasText("Paused after Stop"))
            assertEquals(3, prompts.size)
            assertEquals(1, cuts.size)
            return
        }
        assertEquals(4, prompts.size)
        assertEquals(2, cuts.size)
        assertEquals(cuts.first(), cuts.last())
        assertEquals(
            "3",
            cuts
                .last()
                .getValue("expectedHistory")
                .jsonObject
                .text("sequence"),
        )
        val ids =
            app.cloud.frames
                .filter { it.text("op") == "messages.truncateFrom" }
                .map { it.text("id") }
        assertEquals(2, ids.distinct().size)
        assertEquals("Review both", prompts.last().text)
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
