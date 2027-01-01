package build.zeros.android.session.above

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.util.Base64
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.person
import build.zeros.android.cloud.SampleMessages.reading
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream

@RunWith(AndroidJUnit4::class)
class PeopleFlowTest : AboveFlow() {
    init {
        workspace.fields["createdByUserId"] = JsonPrimitive(SampleAccount.COLLEAGUE)
        workspace.fields["canExecute"] = JsonPrimitive(true)
    }

    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "session-$name")

    private fun menu(name: String) {
        press("More")
        compose.onNodeWithText(name).performScrollTo().performClick()
        compose.waitForIdle()
    }

    private fun shared() {
        val other = person("Can you check the sign-in page?")
        val unknown = person("Without a receipt")
        chat.senders[other.id] = SampleAccount.COLLEAGUE
        chat.senders[unknown.id] = null
        app.cloud.say(chat, unknown, agent("Done"), other, agent("No changes needed."), person("Just the rows"))
        open()
        waitFor(hasText("Maya"))
    }

    @Test
    fun onlyMyMessagesAreInTheList() {
        shared()
        save("023-initial")
        menu("Your messages")
        waitFor(hasText("Just the rows"))
        save("144")
        compose.onNodeWithText("Just the rows").assertIsDisplayed()
        compose.onAllNodesWithText("Can you check the sign-in page?").assertCountEquals(0)
        compose.onAllNodesWithText("Without a receipt").assertCountEquals(0)
    }

    @Test
    fun theMakerCanDifferFromTheLogin() {
        open()
        menu("Workspace details")
        waitFor(hasText("Maya"))
        save("143")
        compose.onNodeWithText("Maya").assertIsDisplayed()
    }

    @Test
    fun theLoginCanDifferFromTheMaker() {
        workspace.fields["creatorUserId"] = JsonPrimitive(SampleAccount.COLLEAGUE)
        workspace.fields["following"] = JsonPrimitive(true)
        workspace.fields["createdByUserId"] = JsonPrimitive(SampleAccount.ID)
        app.cloud.change(workspace)
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = {
            throw SampleRefusal(
                409,
                "agent_login_required",
                "The Creator needs to connect claude",
                buildJsonObject {
                    put("agent", "claude")
                    put("loginRequiredFrom", "creator")
                },
            )
        }
        open()
        send("Run the parity tests again and fix what fails")
        waitFor(hasText("Maya has to connect Claude Code"))
        save("148")
        compose.onNodeWithText("Maya has to connect Claude Code").assertIsDisplayed()
    }

    @Test
    fun theMemberPhotoIsBesideTheMessage() {
        val bytes = ByteArrayOutputStream()
        val color = 0xffffd5a6.toInt()
        Bitmap.createBitmap(100, 100, Bitmap.Config.ARGB_8888).apply {
            eraseColor(0xffba6247.toInt())
            val canvas = Canvas(this)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG)
            paint.color = color
            canvas.drawCircle(50f, 43f, 23f, paint)
            canvas.drawCircle(50f, 107f, 37f, paint)
            compress(Bitmap.CompressFormat.PNG, 100, bytes)
        }
        val url = "data:image/png;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
        val members = SampleAccount.members.getValue("members").jsonArray
        app.cloud.routes["GET /v1/organizations/{id}/members"] = {
            val other = JsonObject(members.last().jsonObject + ("avatar_url" to JsonPrimitive(url)))
            buildJsonObject { put("members", JsonArray(listOf(members.first(), other))) }
        }
        shared()
        val name = compose.onNodeWithText("Maya").fetchSemanticsNode()
        val center = name.boundsInRoot.center
        val x = (name.boundsInRoot.right + 16 * name.layoutInfo.density.density).toInt()
        app.waitUntil { compose.pictureWithDialogs().getPixel(x, center.y.toInt()) == color }
        save("023")
    }

    private fun prompt(
        words: String,
        model: String,
        status: String = "completed",
    ): SampleMessage {
        val message = person(words, turn = status)
        return SampleMessage(message.id, message.kind) { time ->
            val row = message.payload(time)
            val summary = row.getValue("turnSummary").jsonObject
            val run = buildJsonObject { put("model", model) }
            JsonObject(row + ("turnSummary" to JsonObject(summary + ("run" to run))))
        }
    }

    @Test
    fun anAnswerByAnotherModelHasOneLine() {
        app.cloud.say(
            chat,
            prompt("Check both", "claude-opus-5-6"),
            agent("Both pass."),
            prompt("Write the release note", "claude-sonnet-5-6"),
            agent("Working rows now match."),
            prompt("Keep it short", "claude-sonnet-5-6"),
            agent("Done."),
        )
        open()
        waitFor(hasText("Working rows now match."))
        save("044")
        compose.onAllNodesWithText("Switched to Sonnet 5.6").assertCountEquals(1)
    }

    @Test
    fun switchingPlanOnAndOffDoesNotChangeTheModel() {
        fun toggle(
            from: String,
            to: String,
        ) = SampleMessage("mode-$to", "mode_switch") { time ->
            buildJsonObject {
                put("id", "mode-$to")
                put("kind", "mode_switch")
                put("axis", "permission")
                put("from", from)
                put("to", to)
                put("source", "user")
                put("createdAt", time)
            }
        }
        app.cloud.say(
            chat,
            person("Just check"),
            toggle("full-access", "plan"),
            toggle("plan", "full-access"),
            agent("Done."),
        )
        open()
        waitFor(hasText("Just check"))
        compose.onAllNodesWithText("Switched to", substring = true).assertCountEquals(0)
    }

    @Test
    fun aFormerMemberHasNoNameOrPicture() {
        val other = person("One change")
        chat.senders[other.id] = "former"
        app.cloud.say(chat, other)
        open()
        waitFor(hasText("Former member"))
        compose.onNodeWithText("Maya").assertDoesNotExist()
    }

    private fun savedPlan(
        owner: String,
        length: Int = 0,
    ) {
        val prompt = person("Plan the change", turn = "completed")
        val plan = agent("Check both screens first.")
        chat.senders[prompt.id] = owner
        app.cloud.say(
            chat,
            prompt,
            *Array(length) { if (it % 2 == 0) reading("file$it") else agent("Answer number $it") },
            SampleMessage(plan.id, plan.kind) { time ->
                JsonObject(plan.payload(time) + ("codexPlanReady" to JsonPrimitive(true)))
            },
        )
        open()
    }

    private fun checkSavedPlan() {
        waitFor(hasText("Plan ready for review"))
        val words = "Check both screens first."
        compose.onAllNodesWithText(words).assertCountEquals(1)
        compose.onNodeWithText(words).assertIsDisplayed()
    }

    @Test
    fun mySavedPlanCanBeAnswered() {
        savedPlan(SampleAccount.ID)
        checkSavedPlan()
        compose.onNodeWithText("Approve").assertIsDisplayed()
    }

    @Test
    fun anotherPersonsSavedPlanCannotBeAnswered() {
        savedPlan(SampleAccount.COLLEAGUE)
        waitFor(hasText("Maya"))
        checkSavedPlan()
        compose.onNodeWithText("Approve").assertDoesNotExist()
    }

    @Test
    fun myTurnCanStillBeAnswered() {
        app.cloud.actingUserId = SampleAccount.ID
        open()
        play("approval")
        press("Allow once")
        waitUntilGone(hasText("Allow once"))
        assertEquals(1, app.cloud.frames.count { it.text("type") == "AGENT_PERMISSION_RESPONSE" })
    }

    @Test
    fun anotherPersonsTurnDoesNotOfferMeAnApproval() {
        app.cloud.actingUserId = SampleAccount.COLLEAGUE
        open()
        play("approval")
        compose.waitForIdle()
        compose.onNodeWithText("Allow once").assertDoesNotExist()
    }

    @Test
    fun myLongSavedPlanCanBeAnswered() {
        savedPlan(SampleAccount.ID, 998)
        waitFor(hasText("Answer number 997", substring = true) or hasText("Plan ready for review"))
        compose.onNodeWithText("Approve").assertIsDisplayed()
    }

    @Test
    fun aFailedAttemptWithoutWordsDoesNotChangeTheModel() {
        app.cloud.say(
            chat,
            prompt("First", "claude-opus-5-6"),
            agent("First answer"),
            prompt("Try Sonnet", "claude-sonnet-5-6", "failed"),
            prompt("Try again", "claude-opus-5-6"),
            agent("Last answer"),
        )
        open()
        waitFor(hasText("Last answer"))
        compose.onAllNodesWithText("Switched to", substring = true).assertCountEquals(0)
    }

    @Test
    fun editingRemovesTheOldModelLineWithThePrompt() {
        app.cloud.say(
            chat,
            prompt("First", "claude-opus-5-6"),
            agent("First answer"),
            prompt("Try Sonnet", "claude-sonnet-5-6"),
            agent("Last answer"),
        )
        open()
        waitFor(hasText("Switched to Sonnet 5.6"))
        compose.onNodeWithText("Try Sonnet").performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        val hold = CompletableDeferred<Unit>()
        val history = "POST /v1/cloud-v2/workspaces/{id}/history"
        val prompts = "POST /v1/cloud-v2/workspaces/{id}/prompts"
        for (route in listOf(history, prompts)) {
            val original = app.cloud.routes.getValue(route)
            app.cloud.routes[route] = {
                hold.await()
                original(it)
            }
        }
        try {
            field.performTextReplacement("Keep Opus")
            press("Send")
            waitFor(hasText("Keep Opus") and !hasSetTextAction())
            waitUntilGone(hasText("Try Sonnet"))
            compose.onAllNodesWithText("Switched to", substring = true).assertCountEquals(0)
        } finally {
            hold.complete(Unit)
        }
    }

    @Test
    fun aMissingDirectoryDoesNotLetMeEditSomeoneElsesWords() {
        val other = person("A teammate wrote this")
        chat.senders[other.id] = SampleAccount.COLLEAGUE
        app.cloud.routes["GET /v1/organizations/{id}/members"] = { throw SampleRefusal(503, "offline") }
        app.cloud.say(chat, other, agent("Done"))
        open()
        waitFor(hasText("A teammate wrote this"))
        waitFor(hasText("Unknown sender"))
        compose.onNodeWithText("A teammate wrote this").performTouchInput { longClick() }
        waitFor(hasText("Copy"))
        compose.onNodeWithText("Edit and send again").assertDoesNotExist()
    }

    @Test
    fun aMissingReceiptNeverPermitsEditing() {
        val other = person("Another device")
        chat.senders[other.id] = null
        app.cloud.say(chat, other, agent("Done"))
        open()
        waitFor(hasText("Another device"))
        waitFor(hasText("Unknown sender"))
        compose.onNodeWithText("Another device").performTouchInput { longClick() }
        waitFor(hasText("Copy"))
        compose.onNodeWithText("Edit and send again").assertDoesNotExist()
    }

    @Test
    fun myLiveMessageAppearsBeforeHistoryArrives() {
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        val revision = chat.revision
        val message = person("From device", turn = "running")
        compose.runOnIdle {
            chat.senders[message.id] = SampleAccount.ID
            app.cloud.status(chat, LiveState.Working)
            app.cloud.stream(chat, message)
        }
        waitFor(hasText("From device"))
        menu("Your messages")
        waitFor(hasText("From device"))
        waitFor(hasText("how does the run stream loader work on iOS?"))
        compose.onNodeWithText("From device").assertIsDisplayed()
        assertEquals(revision, chat.revision)
    }

    @Test
    fun aNewWriterGetsAFreshLookupBeforeAnyFormerMemberLabel() {
        shared()
        val bo = "44444444-4444-4444-8444-444444444444"
        val message = person("I just joined", turn = "running")
        val members = SampleAccount.members.getValue("members").jsonArray
        val added =
            buildJsonObject {
                put("id", bo)
                put("display_name", "Bo")
                put("email", "bo@example.invalid")
            }
        val requested = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var reads = 0
        compose.runOnIdle {
            app.cloud.routes["GET /v1/organizations/{id}/members"] = {
                reads++
                requested.complete(Unit)
                release.await()
                buildJsonObject { put("members", JsonArray(members + added)) }
            }
            chat.senders[message.id] = bo
            app.cloud.status(chat, LiveState.Working)
            app.cloud.stream(chat, message)
        }
        try {
            waitFor(hasText("I just joined"))
            app.waitUntil { requested.isCompleted }
            compose.onAllNodesWithText("Unknown sender").assertCountEquals(1)
            compose.onNodeWithText("Former member").assertDoesNotExist()
            assertEquals(1, reads)
        } finally {
            compose.runOnUiThread { release.complete(Unit) }
        }
        waitFor(hasText("Bo"))
        compose.runOnIdle { app.cloud.say(chat) }
        compose.onNodeWithText("Bo").assertIsDisplayed()
        assertEquals(1, reads)
    }

    @Test
    @OptIn(ExperimentalCoroutinesApi::class)
    fun loadingOlderMessagesDoesNotRetryASenderLookup() {
        shared()
        val history = "POST /v1/cloud-v2/workspaces/{id}/history"
        val original = app.cloud.routes.getValue(history)
        val release = CompletableDeferred<Unit>()
        val lookups = mutableListOf<Long>()
        compose.runOnIdle {
            app.cloud.routes[history] = {
                if (it.body.text("op") == "messages.senders") {
                    lookups += compose.mainClock.currentTime
                    release.await()
                    throw SampleRefusal(503, "offline")
                }
                original(it)
            }
            app.cloud.say(chat, person("Who wrote this?"))
        }
        app.waitUntil { lookups.isNotEmpty() }
        menu("Your messages")
        // A known row means the sheet has read the chat and is following sender receipts.
        waitFor(hasText("Just the rows"))
        compose.onNodeWithText("Your messages").assertIsDisplayed()
        val failedAt = compose.mainClock.currentTime
        compose.runOnUiThread {
            // Let the next automatic page load run after the failure arrives but before the sheet redraws.
            Snapshot.withMutableSnapshot {
                release.complete(Unit)
                compose.mainClock.scheduler.advanceTimeBy(1_000)
            }
        }
        waitFor(hasText("Couldn’t load earlier ones"))
        compose.runOnIdle { assertEquals(1, lookups.size) }
        press("Try again")
        app.waitUntil { lookups.size >= 2 }
        compose.runOnIdle {
            assertEquals(2, lookups.size)
            assertTrue(lookups.last() - failedAt < 30_000)
        }
    }

    @Test
    fun yourMessagesOpensWhenReceiptsAreUnavailable() {
        val history = "POST /v1/cloud-v2/workspaces/{id}/history"
        val original = app.cloud.routes.getValue(history)
        val lookups = mutableListOf<Long>()
        var offline = true
        compose.runOnIdle {
            app.cloud.routes[history] = {
                if (it.body.text("op") == "messages.senders") {
                    lookups += compose.mainClock.currentTime
                    if (offline) throw SampleRefusal(503, "offline")
                }
                original(it)
            }
            app.cloud.say(chat, person("From Mac"))
        }
        open()
        waitFor(hasText("From Mac"))
        // Cover the automatic retry that can already have happened on a slow phone.
        compose.mainClock.advanceTimeBy(30_000)
        menu("Your messages")
        waitFor(hasText("Couldn’t load your messages"))
        compose.onNodeWithText("Your messages").assertIsDisplayed()
        compose.onNodeWithText("From Mac").assertDoesNotExist()
        compose.onNodeWithText("Couldn’t load your messages").assertIsDisplayed()
        save("144-receipts")
        val attempts =
            compose.runOnIdle {
                assertTrue(lookups.size >= 2)
                // The tap must not start a second lookup alongside the reader's 30-second retry.
                assertTrue(lookups.zipWithNext().all { (before, after) -> after - before >= 30_000 })
                offline = false
                lookups.size
            }
        press("Try again")
        waitFor(hasText("From Mac"))
        assertEquals(attempts + 1, lookups.size)
        compose.pressBack()
        compose.onNodeWithText("Unknown sender").assertDoesNotExist()
        compose.onNodeWithText("From Mac").performTouchInput { longClick() }
        compose.onNodeWithText("Edit and send again").assertIsDisplayed()
    }

    @Test
    fun aReceiptFailureKeepsKnownMessagesOnly() {
        shared()
        val history = "POST /v1/cloud-v2/workspaces/{id}/history"
        val original = app.cloud.routes.getValue(history)
        app.cloud.routes[history] = {
            if (it.body.text("op") == "messages.senders") throw SampleRefusal(503, "offline")
            original(it)
        }
        compose.runOnIdle { app.cloud.say(chat, person("Who wrote this?")) }
        waitFor(hasText("Who wrote this?"))
        app.waitUntil { compose.onAllNodesWithText("Unknown sender").fetchSemanticsNodes().size == 2 }
        menu("Your messages")
        compose.onNodeWithText("Just the rows").assertIsDisplayed()
        compose.onNodeWithText("Who wrote this?").assertDoesNotExist()
        compose.onNodeWithText("Couldn’t load earlier ones").assertIsDisplayed()
    }

    @Test
    @OptIn(ExperimentalCoroutinesApi::class)
    fun aDepartedMakerLosesTheNameWhenDetailsOpen() {
        shared()
        val members = SampleAccount.members.getValue("members").jsonArray
        val release = CompletableDeferred<Unit>()
        compose.runOnIdle {
            app.cloud.routes["GET /v1/organizations/{id}/members"] = {
                release.await()
                buildJsonObject { put("members", JsonArray(listOf(members.first()))) }
            }
        }
        compose.runOnUiThread { compose.mainClock.scheduler.advanceTimeBy(181_000) }
        menu("Workspace details")
        waitFor(hasText("Made on", substring = true))
        try {
            compose.onNodeWithText("Maya").assertIsDisplayed()
        } finally {
            compose.runOnUiThread { release.complete(Unit) }
        }
        waitUntilGone(hasText("Maya"))
        compose.pressBack()
        waitFor(hasText("Former member"))
    }

    @Test
    @OptIn(ExperimentalCoroutinesApi::class)
    fun returningToTheAppKeepsTheOldNameUntilTheNewOneArrives() {
        shared()
        val members = SampleAccount.members.getValue("members").jsonArray
        val release = CompletableDeferred<Unit>()
        var reads = 0
        compose.runOnIdle {
            app.cloud.routes["GET /v1/organizations/{id}/members"] = {
                reads++
                release.await()
                val renamed = JsonObject(members.last().jsonObject + ("display_name" to JsonPrimitive("May")))
                buildJsonObject { put("members", JsonArray(listOf(members.first(), renamed))) }
            }
        }
        val scenario = compose.activityRule.scenario
        scenario.moveToState(Lifecycle.State.CREATED)
        compose.runOnUiThread { compose.mainClock.scheduler.advanceTimeBy(181_000) }
        scenario.moveToState(Lifecycle.State.RESUMED)
        compose.waitForIdle()
        try {
            assertEquals(1, reads)
            compose.onNodeWithText("Maya").assertIsDisplayed()
        } finally {
            compose.runOnUiThread { release.complete(Unit) }
        }
        waitFor(hasText("May"))
        menu("Workspace details")
        waitFor(hasText("Made on", substring = true))
        compose.onNodeWithText("May").assertIsDisplayed()
        assertEquals(1, reads)
    }
}
