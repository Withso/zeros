package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.hasFeature
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.live.LiveState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class FastFlowTest : AboveFlow() {
    private val model get() = compose.onNodeWithText("Opus 5.6 High")

    private fun models() {
        open()
        field.performClick()
        app.keyboard = 281.dp
        waitFor(hasText("Opus 5.6 High"))
        model.performClick()
        waitFor(hasText("Sonnet 5.6"))
        compose.mainClock.advanceTimeBy(600)
    }

    private fun toggle() {
        compose.onNodeWithText("Fast").performClick()
        compose.mainClock.advanceTimeBy(600)
    }

    @Test
    fun historySetsTheSwitchForThisChat() {
        chat.speed = "fast"
        models()
        compose.pressBack()
        compose.onNodeWithContentDescription("Fast").assertIsDisplayed()
        model.performClick()
        toggle()
        compose.pressBack()
        send("Standard")
        app.waitUntil { prompts.size == 1 }
        assertEquals("off", prompts.single().body.text("speed"))
    }

    @Test
    fun fastIsOnlyOfferedForAModelThatCanRunIt() {
        models()
        compose.onNodeWithText("Fast").assertIsDisplayed()
        Screenshots.save(compose.pictureWithDialogs(), "composer-065")
        toggle()
        Screenshots.save(compose.pictureWithDialogs(), "composer-067")
        compose.pressBack()
        compose.onNodeWithContentDescription("Fast").assertIsDisplayed()
        model.performClick()
        press("Sonnet 5.6")
        press("Sonnet 5.6 High")
        compose.onNodeWithText("Fast").assertDoesNotExist()
        compose.onNodeWithContentDescription("Fast").assertDoesNotExist()
        compose.pressBack()
        send("Use the other model")
        app.waitUntil { prompts.size == 1 }
        assertTrue("speed" !in prompts.single().body)
    }

    @Test
    fun aServerWithoutSpeedKeepsTheOldMenuAndRequest() {
        app.cloud.composer.offersSpeed = false
        models()
        compose.onNodeWithText("Fast").assertDoesNotExist()
        compose.pressBack()
        send("As usual")
        app.waitUntil { prompts.size == 1 }
        assertTrue("speed" !in prompts.single().body)
    }

    @Test
    fun theSwitchCanChangeWhileTheMessageWaits() {
        models()
        toggle()
        compose.pressBack()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Second")
        waitFor(hasText("1 queued"))
        model.performClick()
        toggle()
        compose.pressBack()
        app.closeKeyboard()
        press("1 queued")
        press("More for this message")
        press("Edit")
        waitFor(hasText("Editing queued message"))
        compose.onNodeWithContentDescription("Fast").assertIsDisplayed()
        press("Save")
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 2 }
        assertEquals(listOf("fast", "fast"), prompts.map { it.body.text("speed") })
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        send("Third")
        app.waitUntil { prompts.size == 3 }
        assertEquals("off", prompts.last().body.text("speed"))
    }

    private val route = "POST /v1/cloud-v2/workspaces/{id}/prompts"
    private val attempts get() = app.cloud.requests.filter { it.route == route }

    private fun refuseSpeeds() {
        val take = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = {
            assertTrue(it.hasFeature("prompt-speed-v1"))
            if ("speed" in it.body) throw SampleRefusal(503, "prompt_speed_unavailable")
            take(it)
        }
    }

    @Test
    fun turningFastOnThenOffDoesNotAskForSpeed() {
        refuseSpeeds()
        models()
        toggle()
        toggle()
        compose.pressBack()
        send("As before")
        app.waitUntil { attempts.isNotEmpty() }
        assertTrue("speed" !in attempts.single().body)
        app.waitUntil { prompts.size == 1 }
        assertEquals("As before", prompts.single().text)
    }

    @Test
    fun turningFastOffInAnEditWithdrawsTheRefusedChoice() {
        refuseSpeeds()
        models()
        toggle()
        compose.pressBack()
        send("Keep these words")
        waitFor(hasText("Fast isn’t available right now"))
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        model.performClick()
        toggle()
        compose.pressBack()
        assertTrue(prompts.isEmpty())
        press("Save")
        app.waitUntil { attempts.size == 2 }
        assertEquals(listOf("fast", null), attempts.map { it.body.text("speed") })
        assertTrue("speed" !in attempts.last().body)
        app.waitUntil { prompts.size == 1 }
        assertEquals("Keep these words", prompts.single().text)
    }

    @Test
    fun aChatThatRanFastNeedsAnExplicitOffEvenDuringAnOutage() {
        chat.speed = "fast"
        refuseSpeeds()
        models()
        toggle()
        compose.pressBack()
        send("Standard")
        waitFor(hasText("Couldn’t be sent"))
        app.closeKeyboard()
        compose.runOnIdle { app.keyboard = 0.dp }
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), "waiting-refused")
        compose.runOnIdle { app.fontScale = 2f }
        Screenshots.save(compose.pictureWithDialogs(), "waiting-refused-large")
        assertEquals("off", attempts.single().body.text("speed"))
        press("Try again")
        app.waitUntil { attempts.size == 2 }
        assertEquals(attempts.first().body, attempts.last().body)
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun afterOffWasAcceptedTheNextMessageNeedsNoSpeed() {
        models()
        toggle()
        compose.pressBack()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        model.performClick()
        toggle()
        compose.pressBack()
        send("Standard")
        app.waitUntil { prompts.size == 2 && chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        refuseSpeeds()
        send("Still standard")
        app.waitUntil { attempts.size == 3 }
        assertEquals(listOf("fast", "off", null), attempts.map { it.body.text("speed") })
        app.waitUntil { prompts.size == 3 }
    }

    @Test
    fun aNewerRecordFromAnotherDeviceEndsFast() {
        models()
        toggle()
        compose.pressBack()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle {
            app.cloud.status(chat, LiveState.Idle)
            chat.speed = "off"
            chat.title = "Another device"
            val accepted = Instant.parse(prompts.single().acceptedAt)
            app.cloud.say(chat, at = accepted.plusSeconds(1))
            app.cloud.replaced(chat)
        }
        waitFor(hasText("Another device", substring = true))
        compose.onNodeWithContentDescription("Fast").assertDoesNotExist()
        send("Second")
        app.waitUntil { prompts.size == 2 }
        assertTrue("speed" !in prompts.last().body)
    }

    @Test
    fun aFastReceiptCountsBeforeHistoryCatchesUp() {
        models()
        toggle()
        compose.pressBack()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        refuseSpeeds()
        model.performClick()
        toggle()
        compose.pressBack()
        send("Standard")
        waitFor(hasText("Couldn’t be sent"))
        assertEquals(listOf("fast", "off"), attempts.map { it.body.text("speed") })
        assertEquals("First", prompts.single().text)
    }

    @Test
    fun takingBackFastOnARefusedMessageIsAnExplicitEdit() {
        refuseSpeeds()
        models()
        toggle()
        compose.pressBack()
        send("Keep the draft")
        waitFor(hasText("Fast isn’t available right now"))
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        model.performClick()
        press("Sonnet 5.6")
        assertTrue(prompts.isEmpty())
        press("Save")
        app.waitUntil { prompts.size == 1 }
        assertTrue("speed" !in prompts.single().body)
        assertEquals("Keep the draft", prompts.single().text)
    }

    @Test
    fun unavailableSpeedWaitsForTryAgainWithTheSameWordsAndSpeed() {
        val take = app.cloud.routes.getValue(route)
        refuseSpeeds()
        models()
        toggle()
        compose.pressBack()
        send("Keep these words")
        waitFor(hasText("Fast isn’t available right now"))
        compose.mainClock.advanceTimeBy(31000)
        assertTrue(prompts.isEmpty())
        val first = attempts.single()
        model.performClick()
        toggle()
        compose.pressBack()
        compose.onNodeWithContentDescription("Fast").assertDoesNotExist()
        app.cloud.routes[route] = take
        press("Try again")
        app.waitUntil { prompts.size == 1 }
        assertEquals(listOf(first.body, first.body), attempts.map { it.body })
        assertEquals(first.body - "expectedStopCount", prompts.single().body)
        assertEquals("fast", prompts.single().body.text("speed"))
        assertEquals("Keep these words", prompts.single().text)
    }

    @Test
    fun queuedFastNeedsOffEvenBeforeItsReceipt() {
        models()
        compose.pressBack()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        model.performClick()
        toggle()
        compose.pressBack()
        send("Second")
        waitFor(hasText("1 queued"))
        model.performClick()
        toggle()
        compose.pressBack()
        send("Third")
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 2 }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 3 }
        assertEquals(listOf(null, "fast", "off"), prompts.map { it.body.text("speed") })
    }

    @Test
    fun aDraftRemembersOffInAnEstablishedChat() {
        chat.speed = "fast"
        models()
        toggle()
        compose.pressBack()
        write("Standard after restart")
        compose.mainClock.advanceTimeBy(1500)
        app.resetPhone()
        app.waitUntil {
            compose.onAllNodes(hasText(workspace.name)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        open()
        waitFor(hasText("Standard after restart"))
        press("Send")
        app.waitUntil { prompts.size == 1 }
        assertEquals("off", prompts.single().body.text("speed"))
    }

    @Test
    fun cancellingAnEditRestoresTheFieldsOwnSpeed() {
        models()
        compose.pressBack()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Waiting")
        app.closeKeyboard()
        press("1 queued")
        press("More for this message")
        press("Edit")
        waitFor(hasText("Editing queued message"))
        model.performClick()
        toggle()
        compose.pressBack()
        press("Stop changing")
        compose.onNodeWithContentDescription("Fast").assertDoesNotExist()
    }

    @Test
    fun aModelWithoutFastClearsThePreviousSpeed() {
        chat.speed = "fast"
        models()
        press("Sonnet 5.6")
        send("Standard")
        app.waitUntil { prompts.size == 1 }
        assertEquals("off", prompts.single().body.text("speed"))
    }

    @Test
    fun clearStartsWithoutFast() {
        models()
        toggle()
        compose.pressBack()
        send("/clear")
        waitFor(hasText("No messages yet"))
        send("Fresh")
        app.waitUntil { prompts.size == 1 }
        assertTrue("speed" !in prompts.single().body)
    }

    @Test
    fun anUnknownSpeedIsVisibleAndUntouchedUntilTurnedOff() {
        chat.speed = "ultrafast"
        models()
        compose.pressBack()
        compose.onNodeWithContentDescription("Fast").assertIsDisplayed()
        send("Keep it")
        app.waitUntil { chat.state == LiveState.Working }
        assertTrue("speed" !in prompts.single().body)
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        model.performClick()
        toggle()
        compose.pressBack()
        send("Stop it")
        app.waitUntil { prompts.size == 2 }
        assertEquals("off", prompts.last().body.text("speed"))
    }

    @Test
    fun aFailedCatalogStillShowsTheSpeedThatWillGo() {
        chat.speed = "fast"
        app.cloud.routes["GET /v1/cloud-v2/workspaces/{id}/agent-options"] = { throw SampleRefusal(503, "BUSY") }
        open()
        field.performClick()
        waitFor(hasContentDescription("Fast"))
        send("Keep it")
        app.waitUntil { prompts.size == 1 }
        assertEquals("fast", prompts.single().body.text("speed"))
    }

    @Test
    fun editingOnlyWordsKeepsFastWithoutACapabilityAnswer() {
        refuseSpeeds()
        models()
        toggle()
        compose.pressBack()
        send("First")
        waitFor(hasText("Fast isn’t available right now"))
        app.cloud.composer.offersSpeed = false
        app.resetPhone()
        app.waitUntil {
            compose.onAllNodes(hasText(workspace.name)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        open()
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        compose.onNodeWithContentDescription("Fast").assertIsDisplayed()
        write(" more")
        press("Save")
        app.waitUntil { attempts.size == 2 }
        assertEquals(listOf("fast", "fast"), attempts.map { it.body.text("speed") })
        assertTrue(prompts.isEmpty())
    }
}
