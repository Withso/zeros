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
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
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

    private fun openPage(known: Boolean = true) {
        // Only the indexed range arrived. The live window and the previous page are unavailable.
        app.cloud.operations["messages.window"] = { _, _ -> throw SampleRefusal(403, "forbidden") }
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
        val start = SampleMessages.person("Review the draft", "first", "failed", attachments = files)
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
        assertEquals("Review both", prompts.single().text)
        assertEquals(true, ".context/draft.txt" in prompts.single().attachments.toString())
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
