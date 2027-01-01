package build.zeros.android.session.above

import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.live.LiveState
import build.zeros.core.send.SavedSends
import build.zeros.core.send.SendQueueChange
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.util.UUID

@RunWith(AndroidJUnit4::class)
open class StopFlowTest : AboveFlow() {
    init {
        app.cloud.prompts.targetsStop = false
    }

    protected val stopRoute = "POST /v1/cloud-v2/workspaces/{id}/prompts/stop"
    internal val stops get() = app.cloud.requests.filter { it.route == stopRoute }
    private val list = "GET /v1/cloud-v2/workspaces/{id}/prompts"

    private fun save(name: String) {
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(
            compose
                .onAllNodes(isRoot())
                .onFirst()
                .captureToImage()
                .asAndroidBitmap(),
            "session-$name",
        )
    }

    protected fun begin() {
        open()
        send("Run the parity tests again and fix what fails")
        app.closeKeyboard()
        waitFor(hasContentDescription("Stop the agent"))
    }

    protected fun stopAgent() = press("Stop the agent")

    protected fun steer() {
        send("Check the logs too")
        app.closeKeyboard()
        press("1 queued")
        press("More for this message")
        press("Send now")
        app.waitUntil { prompts.size == 2 }
    }

    @Test
    fun inFlight() {
        begin()
        val path = list.replace("GET", "POST")
        val post = app.cloud.routes.getValue(path)
        val release = CompletableDeferred<Unit>()
        app.cloud.routes[path] = {
            post(it).also {
                prompts.last().state = "dispatching"
                release.await()
            }
        }
        steer()
        stopAgent()
        compose.mainClock.advanceTimeBy(4_000)
        release.complete(Unit)
        compose.waitForIdle()
        assertEquals(1, stops.size)
        if (app.cloud.prompts.targetsStop) assertEquals("2", stops.single().body.text("expectedSequence"))
    }

    @Test
    fun offlineRetry() {
        begin()
        steer()
        compose.runOnIdle { app.cloud.prompts.deliverSteer(chat) }
        val read = app.cloud.routes.getValue(list)
        app.cloud.routes[list] = { throw IOException() }
        stopAgent()
        compose.mainClock.advanceTimeBy(1_000)
        app.cloud.routes[list] = read
        press("Try again")
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(1, stops.size)
        if (app.cloud.prompts.targetsStop) assertEquals("2", stops.single().body.text("expectedSequence"))
    }

    private fun openBeforeHistory(): CompletableDeferred<Unit> {
        val gate = CompletableDeferred<Unit>()
        val route = "POST /v1/cloud-v2/workspaces/{id}/history"
        val history = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = {
            if (it.body.text("op") == "messages.range") gate.await()
            history(it)
        }
        app.cloud.prompts.take(
            workspace,
            buildJsonObject {
                put("chatId", chat.id)
                put("userMessageId", UUID.randomUUID().toString())
                putJsonArray("prompt") {
                    addJsonObject {
                        put("type", "text")
                        put("text", "First turn")
                    }
                }
            },
        )
        open()
        waitFor(hasContentDescription("Stop the agent"))
        return gate
    }

    private fun stopBeforeHistoryArrives() {
        val gate = openBeforeHistory()
        stopAgent()
        compose.onNodeWithText("Couldn’t stop").assertIsDisplayed()
        assertEquals(0, stops.size)
        gate.complete(Unit)
        compose.mainClock.advanceTimeBy(3_000)
        waitFor(hasText("First turn"))
    }

    @Test
    fun lateHistoryAllowsAnotherStop() {
        stopBeforeHistoryArrives()
        stopAgent()
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(1, stops.size)
        assertEquals("cancelled", prompts.single().state)
    }

    @Test
    fun lateHistoryAllowsTryAgain() {
        stopBeforeHistoryArrives()
        press("Try again")
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(1, stops.size)
        assertEquals("cancelled", prompts.single().state)
    }

    @Test
    fun lateHistoryRetryCannotStopATurnStartedAfterTheTap() {
        stopBeforeHistoryArrives()
        val read = app.cloud.routes.getValue(list)
        app.cloud.routes[list] = {
            app.cloud.routes[list] = read
            replaceTurn()
            read(it)
        }
        press("Try again")
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(0, stops.size)
        assertEquals("accepted", prompts.last().state)
        compose.onNodeWithText("A newer turn runs").assertIsDisplayed()
        save("107-late-history")
    }

    @Test
    fun lateHistoryNeverLetsStopChooseTheNextTurn() {
        openBeforeHistory()
        val read = app.cloud.routes.getValue(list)
        var asked = false
        app.cloud.routes[list] = {
            asked = true
            app.cloud.routes[list] = read
            replaceTurn()
            read(it)
        }
        stopAgent()
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(true, asked)
        assertEquals(0, stops.size)
        assertEquals("accepted", prompts.last().state)
        compose.onNodeWithText("Couldn’t stop").assertIsDisplayed()
    }

    @Test
    fun stoppingUntilEnded() {
        begin()
        app.cloud.prompts.delayStop = true
        stopAgent()
        compose.mainClock.advanceTimeBy(6_000)
        compose.onNodeWithContentDescription("Stopping").assertIsDisplayed()
        compose.onNodeWithContentDescription("Stop the agent").assertDoesNotExist()
        val request = stops.single()
        assertEquals("0", request.body.text("throughEpoch"))
        if (app.cloud.prompts.targetsStop) {
            assertEquals("1", request.body.text("expectedSequence"))
            assertEquals(prompts.single().id, request.body.text("expectedUserMessageId"))
            assertEquals(
                "workspace-title-code-points, prompt-stop-target-v1",
                request.headers["X-Zeros-Client-Features"],
            )
        } else {
            assertNull(request.body["expectedSequence"])
            assertNull(request.body["expectedUserMessageId"])
            assertEquals("workspace-title-code-points", request.headers["X-Zeros-Client-Features"])
        }
        save("101")
        compose.runOnIdle { app.cloud.prompts.finishStop(chat) }
        compose.mainClock.advanceTimeBy(3_000)
        compose.onNodeWithContentDescription("Stopping").assertDoesNotExist()
        assertEquals(1, stops.size)
    }

    @Test
    fun finishedTwice() {
        begin()
        val route = app.cloud.routes.getValue(stopRoute)
        app.cloud.routes[stopRoute] = {
            app.cloud.status(chat, LiveState.Idle)
            route(it)
        }
        repeat(2) { index ->
            if (index > 0) {
                send("Check the result")
                app.closeKeyboard()
                waitFor(hasContentDescription("Stop the agent"))
            }
            stopAgent()
            compose.mainClock.advanceTimeBy(900)
            compose.onNodeWithText("Already finished").assertIsDisplayed()
            save("105")
            compose.mainClock.advanceTimeBy(10_000)
            compose.onNodeWithText("Already finished").assertDoesNotExist()
        }
        assertEquals(2, stops.size)
    }

    private fun loseStop() {
        begin()
        val route = app.cloud.routes.getValue(stopRoute)
        val read = app.cloud.routes.getValue(list)
        app.cloud.routes[stopRoute] = {
            app.cloud.routes[list] = { throw IOException() }
            throw IOException()
        }
        stopAgent()
        compose.mainClock.advanceTimeBy(5_000)
        compose.onNodeWithText("Not sure if it stopped").assertIsDisplayed()
        save("106")
        press("Check")
        assertEquals(1, stops.size)
        app.cloud.routes[list] = read
        app.cloud.routes[stopRoute] = route
    }

    @Test
    fun stopAgain() {
        loseStop()
        stopAgent()
        compose.mainClock.advanceTimeBy(5_000)
        assertEquals(2, stops.size)
        assertEquals("cancelled", prompts.single().state)
    }

    protected fun replaceTurn(reuseSequence: Boolean = false) {
        app.cloud.status(chat, LiveState.Idle)
        val next = prompts.first().body + ("userMessageId" to JsonPrimitive(UUID.randomUUID().toString()))
        if (reuseSequence) prompts.clear()
        app.cloud.prompts.take(workspace, JsonObject(next))
    }

    @Test
    fun stopAgainCannotReachANewerTurn() {
        loseStop()
        val route = app.cloud.routes.getValue(list)
        app.cloud.routes[list] = {
            app.cloud.routes[list] = route
            replaceTurn()
            route(it)
        }
        stopAgent()
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(1, stops.size)
        assertEquals("accepted", prompts.last().state)
    }
}

@RunWith(AndroidJUnit4::class)
class TargetStopFlowTest : StopFlowTest() {
    init {
        app.cloud.prompts.targetsStop = true
    }

    @Test
    fun anUnrecognizedBadRequestNeverDropsTheTarget() {
        begin()
        val route = app.cloud.routes.getValue(stopRoute)
        app.cloud.routes[stopRoute] = {
            if (it.body["expectedSequence"] != null) throw SampleRefusal(400, "refused")
            route(it)
        }
        stopAgent()
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(1, stops.size)
        assertEquals("accepted", prompts.single().state)
        compose.onNodeWithText("Couldn’t stop").assertIsDisplayed()
    }

    @Test
    fun anOlderServerGetsOneStopAfterAnotherRead() {
        begin()
        app.cloud.prompts.supportsTarget = false
        stopAgent()
        assertEquals(2, stops.size)
        val requests = app.cloud.requests
        val between = requests.subList(requests.indexOf(stops.first()) + 1, requests.indexOf(stops.last()))
        assertEquals(true, between.any { it.method == "GET" && it.path.endsWith("/prompts") })
        assertNull(stops.last().body["expectedSequence"])
        assertNull(stops.last().body["expectedUserMessageId"])
        assertEquals("cancelled", prompts.single().state)
    }

    @Test
    fun stopTargetsTheLatestMessageThatJoinedThisTurn() {
        begin()
        steer()
        compose.runOnIdle { app.cloud.prompts.deliverSteer(chat) }
        app.cloud.prompts.delayStop = true
        stopAgent()
        assertEquals("2", stops.single().body.text("expectedSequence"))
        assertEquals(prompts.last().id, stops.single().body.text("expectedUserMessageId"))
        compose.mainClock.advanceTimeBy(5_000)
        compose.onNodeWithContentDescription("Stopping").assertIsDisplayed()
        compose.runOnIdle { app.cloud.prompts.finishStop(chat) }
        compose.mainClock.advanceTimeBy(3_000)
        compose.onNodeWithContentDescription("Stopping").assertDoesNotExist()
    }

    @Test
    fun aConfirmedSendNowFromTheOtherPhoneBelongsToThisTurn() {
        begin()
        val other =
            buildJsonObject {
                put("chatId", chat.id)
                put("userMessageId", UUID.randomUUID().toString())
                put("mode", "steer")
                putJsonArray("prompt") {
                    addJsonObject {
                        put("type", "text")
                        put("text", "One more from another phone")
                    }
                }
            }
        compose.runOnIdle { app.cloud.prompts.take(workspace, other) }
        waitFor(hasText("One more from another phone"))
        stopAgent()
        assertEquals("2", stops.single().body.text("expectedSequence"))
        assertEquals(prompts.last().id, stops.single().body.text("expectedUserMessageId"))
        assertEquals("cancelled", prompts.first().state)
    }

    @Test
    fun sendNowStillTargetsTheLastFollowUpWhileTheContextIsActive() {
        begin()
        steer()
        compose.runOnIdle {
            app.cloud.prompts.deliverSteer(chat)
            prompts.first().state = "completed"
            app.cloud.prompts.activeOpening = prompts.first().id
        }
        stopAgent()
        assertEquals("2", stops.single().body.text("expectedSequence"))
        assertEquals(prompts.last().id, stops.single().body.text("expectedUserMessageId"))
        assertEquals(LiveState.Idle, chat.state)
    }

    @Test
    fun anExactStopBeforeTheCutLetsTheCorrectionThrough() {
        begin()
        val initial = prompts.single()
        waitFor(hasText(initial.text))
        compose.onNodeWithText(initial.text).performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        field.performTextReplacement("Run just the first test")
        press("Send")
        app.waitUntil { prompts.size == 2 }
        assertEquals(initial.id, stops.single().body.text("expectedUserMessageId"))
        assertEquals("Run just the first test", prompts.last().text)
        assertEquals(1, app.cloud.frames.count { it.text("op") == "messages.truncateFrom" })
    }

    @Test
    fun typingWhileTheQueueReturnsAnEditKeepsTheNewDraftInFront() {
        val saving = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val store = app.sends
        app.queue =
            object : SavedSends by store {
                override suspend fun save(
                    account: AccountKey,
                    chat: ChatAddress,
                    change: SendQueueChange,
                ): Boolean {
                    if (change.head?.contains("\"editing\"") == true) {
                        saving.complete(Unit)
                        release.await()
                    }
                    return store.save(account, chat, change)
                }
            }
        app.resetPhone()
        waitFor(hasText(workspace.name))
        refuseGuard()
        app.waitUntil { saving.isCompleted }
        write("Another thought")
        release.complete(Unit)
        compose.mainClock.advanceTimeBy(1000)
        field.assertTextContains("Another thought")
        press("Edit")
        field.assertTextContains("Keep my correction")
    }

    private fun refuseGuard() {
        workspace.supportsCutRevision = true
        begin()
        val initial = prompts.single()
        waitFor(hasText(initial.text))
        compose.onNodeWithText(initial.text).performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        field.performTextReplacement("Keep my correction")
        app.cloud.operations["messages.truncateFrom"] = { _, params ->
            assertEquals(true, "expectedHistory" in params)
            throw SampleRefusal(409, "CHAT_HISTORY_CHANGED")
        }
        press("Send")
        waitFor(hasText("Chat changed since editing began"))
    }

    @Test
    fun aGuardRefusalLeavesTheAgentRunningAndReturnsOneEdit() {
        refuseGuard()
        assertEquals(1, app.cloud.frames.count { it.text("op") == "messages.truncateFrom" })
        assertEquals(0, stops.size)
        assertEquals("accepted", prompts.single().state)
        field.assertTextContains("Keep my correction")
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Chat changed since editing began"))
        field.assertTextContains("Keep my correction")
        assertEquals(1, app.cloud.frames.count { it.text("op") == "messages.truncateFrom" })
        assertEquals(0, stops.size)
    }

    @Test
    fun aNewerTurnRefusesTheEditBeforeAnyCut() {
        begin()
        val initial = prompts.single()
        waitFor(hasText(initial.text))
        compose.onNodeWithText(initial.text).performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        field.performTextReplacement("Keep my correction")
        val route = app.cloud.routes.getValue(stopRoute)
        val release = CompletableDeferred<Unit>()
        app.cloud.routes[stopRoute] = {
            release.await()
            replaceTurn()
            route(it)
        }
        press("Send")
        app.waitUntil { stops.isNotEmpty() }
        write("And my next thought")
        release.complete(Unit)
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(1, stops.size)
        assertEquals(initial.id, stops.single().body.text("expectedUserMessageId"))
        assertEquals("accepted", prompts.last().state)
        assertEquals(2, prompts.size)
        assertEquals(false, app.cloud.frames.any { it.text("op") == "messages.truncateFrom" })
        val draft = "And my next thought"
        waitFor(hasText("Chat changed since editing began"))
        field.assertTextContains(draft)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Chat changed since editing began"))
        field.assertTextContains(draft)
        press("Edit")
        field.assertTextContains("Keep my correction")
        assertEquals(1, stops.size)
        assertEquals(2, prompts.size)
    }

    @Test
    fun fallbackHappensOnlyOnce() {
        begin()
        app.cloud.routes[stopRoute] = { throw SampleRefusal(400, "invalid_request") }
        stopAgent()
        compose.mainClock.advanceTimeBy(3_000)
        assertEquals(2, stops.size)
        assertNull(stops.last().body["expectedSequence"])
        assertNull(stops.last().body["expectedUserMessageId"])
        assertEquals("accepted", prompts.single().state)
    }

    @Test
    fun newerAtTheServer() = race(false)

    @Test
    fun newerBeforeFallback() = race(true)

    @Test
    fun restoredChatReusingTheSequenceAtTheServer() = race(legacy = false, reuseSequence = true)

    @Test
    fun restoredChatReusingTheSequenceBeforeFallback() = race(legacy = true, reuseSequence = true)

    private fun race(
        legacy: Boolean,
        reuseSequence: Boolean = false,
    ) {
        begin()
        app.cloud.prompts.supportsTarget = !legacy
        val route = app.cloud.routes.getValue(stopRoute)
        app.cloud.routes[stopRoute] = {
            replaceTurn(reuseSequence)
            route(it)
        }
        stopAgent()
        compose.mainClock.advanceTimeBy(900)
        compose.onNodeWithText("A newer turn runs").assertIsDisplayed()
        assertEquals(1, stops.size)
        assertEquals("accepted", prompts.last().state)
    }
}
