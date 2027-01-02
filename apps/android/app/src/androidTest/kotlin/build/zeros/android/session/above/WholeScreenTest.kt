package build.zeros.android.session.above

import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.assertInk
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.retrying
import build.zeros.android.cloud.SampleMessages.running
import build.zeros.android.cloud.hasFeature
import build.zeros.android.cloud.text
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import build.zeros.design.ZerosColors
import kotlinx.coroutines.awaitCancellation
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/** The chat, the cards and the message field together, at the moments that only the whole screen can show. */
@RunWith(AndroidJUnit4::class)
class WholeScreenTest : AboveFlow() {
    private fun report(
        week: Double = 31.0,
        expired: Boolean = false,
        now: Long = System.currentTimeMillis(),
        fiveHourReset: Long = 3_600_000L,
    ) {
        app.cloud.composer.reportsUsage = true
        app.cloud.composer.usage =
            buildJsonObject {
                put("provider", "claude")
                put("plan", "max")
                putJsonArray("windows") {
                    for ((id, value) in listOf("five-hour" to 90.0, "weekly" to week)) {
                        addJsonObject {
                            put("id", id)
                            put("usedPercent", value)
                            val reset = if (id == "five-hour") fiveHourReset else 172_800_000L
                            put("resetsAt", if (expired && id == "five-hour") now - 1 else now + reset)
                            put("observedAt", now)
                            put("cycleId", "w_$id")
                        }
                    }
                }
            }
    }

    @Test
    fun planHintStaysSeenAcrossAMissingReading() {
        report()
        app.cloud.status(chat, LiveState.Working)
        open()
        val hint = "90% of the 5-hour limit used"
        waitFor(hasText(hint))
        val reading = app.cloud.composer.usage
        app.cloud.composer.usage = null
        compose.mainClock.advanceTimeBy(62_000)
        compose.onNodeWithText(hint).assertDoesNotExist()
        app.cloud.composer.usage = reading
        compose.mainClock.advanceTimeBy(62_000)
        compose.onNodeWithText(hint).assertDoesNotExist()
    }

    @Test
    fun planHintWithFastPhone() = withServerClock(-600_000L)

    @Test
    fun planHintWithSlowPhone() = withServerClock(600_000L)

    private fun withServerClock(offset: Long) {
        val server = System.currentTimeMillis() + offset
        app.cloud.serverTime = server
        report(now = server, fiveHourReset = 60_000L)
        open()
        val hint = "90% of the 5-hour limit used"
        compose.mainClock.advanceTimeBy(1000)
        compose.onNodeWithText(hint).assertIsDisplayed()
        compose.mainClock.advanceTimeBy(70_000)
        compose.onNodeWithText(hint).assertDoesNotExist()
    }

    @Test
    fun planHintOpensBothLimitsAndStaysDismissed() {
        report()
        app.cloud.status(chat, LiveState.Working)
        open()
        val hint = "90% of the 5-hour limit used"
        compose.mainClock.advanceTimeBy(1000)
        compose.onNodeWithText(hint).assertIsDisplayed()
        // Quieter than the words, for it is no more than the way to put them away.
        compose.onNodeWithContentDescription("Close").captureToImage().assertInk(ZerosColors.fg3)
        save("above-007")
        val scale = app.fontScale
        compose.runOnIdle { app.fontScale = 2f }
        save("above-007-large")
        compose.runOnIdle { app.fontScale = scale }
        press(hint)
        waitFor(hasText("Claude Max"))
        compose.onNodeWithText("5-hour limit").assertIsDisplayed()
        compose.onNodeWithText("Weekly limit").assertIsDisplayed()
        save("composer-074-limits")
        press("Close")
        waitUntilGone(hasText("Claude Max"))
        compose.onNodeWithText(hint).assertDoesNotExist()
        assertEquals(0, prompts.size)
    }

    @Test
    fun planHintSkipsAnExpiredWindowAndCanBeClosed() {
        report(week = 93.0, expired = true)
        open()
        val hint = "93% of the weekly limit used"
        compose.mainClock.advanceTimeBy(1000)
        compose.onNodeWithText(hint).assertIsDisplayed()
        pressIn(hint, "Close")
        waitUntilGone(hasText(hint))
        compose.onNodeWithText("Claude Max").assertDoesNotExist()
    }

    @Test
    fun planHintNeverShowsAnotherPayersBalance() {
        report()
        app.cloud.composer.payer = SampleAccount.COLLEAGUE
        open()
        compose.mainClock.advanceTimeBy(1000)
        val requests = app.cloud.requests.filter { it.path.endsWith("/agent-options") }
        assertEquals(true, requests.any { it.hasFeature("plan-usage-v1") })
        compose.onNodeWithText("90% of the 5-hour limit used").assertDoesNotExist()
    }

    private fun save(name: String) {
        compose.mainClock.advanceTimeBy(600)
        val screen = compose.onAllNodes(isRoot()).onFirst()
        Screenshots.save(screen.captureToImage().asAndroidBitmap(), name)
    }

    /** From now on, no answer comes back for [route]. */
    private fun hold(route: String) {
        app.cloud.routes[route] = { awaitCancellation() }
    }

    @Test
    fun aQuestionThatIsAnsweredOnAnotherDevice() {
        open()
        play("question")
        waitFor(hasText("Which loader should a working row show?"))
        compose.runOnIdle { app.cloud.answerElsewhere(chat) }
        waitFor(hasText("Answered on another device"))
        save("session-065-screen")
        waitUntilGone(hasText("Send answer"))
        waitUntilGone(hasText("Answered on another device"))
        compose.onNodeWithText("Which loader should a working row show?").assertDoesNotExist()
        compose.onNodeWithText("Run stream").assertIsDisplayed()
    }

    @Test
    fun answersStayInTheChat() {
        open()
        play("question")
        press("Agent puzzle")
        press("Send answer")
        waitUntilGone(hasText("Send answer"))
        waitFor(hasText("Agent puzzle"))
        compose.onNodeWithText("Agent puzzle").assertIsDisplayed()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.closeKeyboard()
        save("session-067-screen")
    }

    @Test
    fun aPlanStaysInTheChatAndOpens() {
        open()
        play("plan")
        press("Reject")
        waitFor(hasText("Plan rejected"))
        play("plan")
        press("Approve")
        waitFor(hasText("Plan approved"))
        waitUntilGone(hasText("Plan ready for review"))
        app.closeKeyboard()
        save("session-061-screen")
        compose.onNodeWithText("Plan approved").performClick()
        waitFor(hasText("Compare both phones", substring = true))
        compose.onNodeWithText("Approve").assertDoesNotExist()
        save("session-061-open")
        press("Back")
        waitUntilGone(hasText("Compare both phones", substring = true))
    }

    // The test clock doesn't drive the background thread that builds the chat page.
    private fun assertStopsStay(
        vararg labels: String,
        duration: Long = 7_000,
    ) {
        val lines = labels.map { compose.onNodeWithText(it) }
        app.waitUntil { lines.all { it.isDisplayed() } }
        compose.mainClock.advanceTimeBy(duration)
        lines.forEach { it.assertIsDisplayed() }
    }

    @Test
    fun theStatusNamesWhoStoppedTheAgent() {
        open()
        send("Check the working rows")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.prompts.stop(chat, by = SampleAccount.COLLEAGUE) }
        assertStopsStay("Stopped by Maya")
        save("session-104-teammate")
        send("Keep going")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.prompts.stop(chat, by = SampleAccount.ID) }
        waitFor(hasText("Stopped by you"))
        save("session-104-me")
        assertEquals(
            emptyList<String>(),
            app.cloud.requests
                .filter {
                    it.hasFeature("prompt-stopper-v1") &&
                        (it.method != "GET" || !it.path.endsWith("/prompts"))
                }.map { it.method },
        )
    }

    @Test
    fun theFirstStopWinsEvenIfWeAlsoTapped() {
        app.cloud.prompts.take(
            workspace,
            buildJsonObject {
                put("chatId", chat.id)
                put(
                    "userMessageId",
                    java.util.UUID
                        .randomUUID()
                        .toString(),
                )
                putJsonArray("prompt") {
                    addJsonObject {
                        put("type", "text")
                        put("text", "Check the logs")
                    }
                }
            },
        )
        open()
        waitFor(hasText("Check the logs"))
        val route = "POST /v1/cloud-v2/workspaces/{id}/prompts/stop"
        val post = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = {
            app.cloud.prompts.stop(chat, by = SampleAccount.COLLEAGUE)
            post(it)
        }
        press("Stop the agent")
        assertStopsStay("Stopped by Maya", duration = 10_000)
        val request = app.cloud.requests.single { it.route == route }
        assertEquals(true, request.hasFeature("prompt-stop-target-v1"))
        assertEquals(prompts.single().id, request.body.text("expectedUserMessageId"))
        compose.onNodeWithText("Stopped by you").assertDoesNotExist()
    }

    @Test
    fun theEarlierStopStillHasANameAfterReopening() {
        open()
        val stops = listOf(SampleAccount.COLLEAGUE to "Stopped by Maya", SampleAccount.ID to "Stopped by you")
        for ((who, line) in stops) {
            send("Check again")
            app.closeKeyboard()
            app.waitUntil { chat.state == LiveState.Working }
            compose.runOnIdle { app.cloud.prompts.stop(chat, by = who) }
            assertStopsStay(line)
        }
        compose.onNodeWithText("Stopped by Maya").assertIsDisplayed()
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        assertStopsStay("Stopped by you", "Stopped by Maya", duration = 10_000)
    }

    @Test
    fun aFormerStopperIsOnlyNamedAfterCheckingMembership() {
        app.cloud.routes["GET /v1/organizations/{id}/members"] = { buildJsonObject { putJsonArray("members") {} } }
        open()
        send("Check the first change")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.prompts.stop(chat, by = SampleAccount.COLLEAGUE) }
        assertStopsStay("Stopped by Former member")
    }

    @Test
    fun aMissingStopperDoesNotBorrowTheWriterOfTheMessage() {
        open()
        send("Check the first change")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.prompts.stop(chat) }
        waitFor(hasText("Stopped on another device"))
        compose.onNodeWithText("Stopped by you").assertDoesNotExist()
    }

    @Test
    fun theChatSaysWhoStoppedIt() {
        app.cloud.prompts.supportsStopper = false
        open()
        send("use run stream for the working rows, and match the desktop easing")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.say(chat, running("pnpm test:ios", "Running the iOS tests", "")) }
        press("Stop the agent")
        waitFor(hasText("Stopped by you"))
        save("session-102-screen")
        send("go on")
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.prompts.stop(chat) }
        waitFor(hasText("Stopped on another device"))
        app.closeKeyboard()
        save("session-104-screen")
    }

    @Test
    fun theAgentReconnects() {
        open()
        send("use run stream for the working rows, and match the desktop easing")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        waitFor(hasContentDescription("Stop the agent"))
        compose.runOnIdle { app.cloud.say(chat, retrying()) }
        waitFor(hasText("Reconnecting the agent…"))
        save("session-149-screen")
        compose.runOnIdle { app.cloud.say(chat, agent("I’ll switch the rows.")) }
        waitUntilGone(hasText("Reconnecting the agent…"))
    }

    @Test
    fun uploadKeepsTheModelAtTheTapWhenItLeavesTheList() = duringUpload(changeModel = true)

    @Test
    fun uploadNeverSendsTheNextDraft() = duringUpload(changeModel = false)

    private fun duringUpload(changeModel: Boolean) {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var release: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") == "attachment.write") {
                release = { answer(frame) }
            } else {
                answer(frame)
            }
        }
        val copy = compose.activity.noBackupFilesDir.resolve("accounts/sample/one/notes.md")
        checkNotNull(copy.parentFile).mkdirs()
        copy.writeText("Notes")
        val file = TileContent.File(copy.name, "text/markdown", copy.length(), copy.path)
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        compose.runOnIdle { app.drafts.change(address) { Draft(Words("Read this"), listOf(Tile("one", file))) } }
        app.waitUntil { release != null }
        press("Send")
        val route = "GET /v1/cloud-v2/workspaces/{id}/agent-options"
        val options = app.cloud.routes.getValue(route)
        var refreshed = false
        app.cloud.routes[route] = {
            refreshed = true
            val all = options(it)
            val agents =
                all.getValue("agents").jsonArray.map { entry ->
                    val agent = entry.jsonObject
                    if (!changeModel || agent.text("id") != "claude") return@map entry
                    val models =
                        agent.getValue("models").jsonArray.filterNot {
                            it.jsonObject.text("id") ==
                                "claude-opus-5-6"
                        }
                    JsonObject(
                        agent + ("models" to JsonArray(models)) + ("defaultModel" to JsonPrimitive("claude-fable-5-2")),
                    )
                }
            JsonObject(all + ("agents" to JsonArray(agents)))
        }
        if (!changeModel) field.performTextReplacement("Private second draft")
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { refreshed }
        compose.runOnIdle {
            app.cloud.answers["WORKSPACE_REQUEST"] = answer
            checkNotNull(release).invoke()
        }
        app.waitUntil { prompts.size == 2 }
        assertEquals("Read this", prompts.last().text)
        assertEquals("claude-opus-5-6", prompts.last().body.text("model"))
        if (!changeModel) compose.onNode(hasSetTextAction() and hasText("Private second draft")).assertIsDisplayed()
    }

    @Test
    fun aMessageOnItsWay() {
        open()
        hold("POST /v1/cloud-v2/workspaces/{id}/prompts")
        send("Run the parity tests again and fix what fails")
        app.closeKeyboard()
        waitFor(hasText("Run the parity tests again and fix what fails") and !hasSetTextAction())
        save("session-086-screen")
        assertEquals(0, prompts.size)
    }

    @Test
    fun stopStaysBesideSend() {
        open()
        send("use run stream for the working rows, and match the desktop easing")
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle { app.cloud.say(chat, running("pnpm test:ios", "Running the iOS tests", "")) }
        write("also update the design gallery")
        waitFor(hasContentDescription("Send"))
        waitFor(hasContentDescription("Stop the agent"))
        save("session-100-screen")
    }

    @Test
    fun stoppingTakesAMoment() {
        open()
        send("use run stream for the working rows, and match the desktop easing")
        app.closeKeyboard()
        app.waitUntil { chat.state == LiveState.Working }
        hold("POST /v1/cloud-v2/workspaces/{id}/prompts/stop")
        press("Stop the agent")
        waitFor(hasText("Stopping…"))
        save("session-101-screen")
    }

    @Test
    fun severalThingsWhileYouWrite() {
        open()
        send("merge it when both dry runs pass")
        app.waitUntil { chat.state == LiveState.Working }
        send("also update the gallery")
        send("then close the old one")
        play("approval")
        waitFor(hasText("Do you want to run this command?"))
        write("and write the note for the release")
        waitFor(hasText("Answer"))
        compose.onNodeWithText("2 queued").assertDoesNotExist()
        save("composer-086-screen")
    }

    @Test
    fun aPictureInTheAnswer() {
        open()
        play("question")
        waitFor(hasText("Which loader should a working row show?"))
        val picture = TileContent.File("Screenshot.png", "image/png", 1_000, place = "")
        val tile = Tile("one", picture, TileState.Ready(".context/local/attachments/one/Screenshot.png"))
        val home = (app.home.place.value as AccountPlace.Inside).home
        val address = home.chats.open(workspace.id, chat.id).address
        compose.runOnIdle { app.drafts.change(address) { Draft(Words(), listOf(tile)) } }
        write("Like this, with the mark on the left")
        save("composer-087-screen")
    }
}
