package build.zeros.android.session.above

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.onNodeWithText
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.DeliveryWork
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.cloud.AccountStore
import build.zeros.core.MeResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.live.LiveState
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

@RunWith(AndroidJUnit4::class)
class RecoveryFlowTest : AboveFlow() {
    private companion object {
        const val AUTOMATIC_ID = "497cb5f9-257b-587c-9894-08ee2c5dcc50"
    }

    private fun save(name: String) = Screenshots.save(compose.pictureWithDialogs(), "session-$name")

    private fun card(name: String) {
        val scale = app.fontScale
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), name)
        compose.runOnIdle { app.fontScale = 2f }
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), "$name-large")
        compose.runOnIdle { app.fontScale = scale }
    }

    @Test
    fun continueWhenTheLimitResets() {
        limit()
        waitFor(hasText("Continue then"))
        card("above-018")
        press("Continue then")
        waitFor(hasText("Continue then") and isSelected())
    }

    @Test
    fun anUnexplainedFailureOffersARetry() {
        val first = SampleMessages.person("Check the list", "check", "failed")
        app.cloud.say(chat, first)
        open()
        waitFor(hasText("The agent stopped"))
        compose.onNodeWithText("Something went wrong").assertIsDisplayed()
        card("above-017")
        press("Try again")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(1, prompts.size)
    }

    @Test
    fun aLaterReceiptWithoutHistoryDisarmsContinueThen() {
        limit()
        press("Continue then")
        waitFor(hasText("Continue then") and isSelected())
        compose.runOnIdle { receipt("other", "Mac", "completed") }
        app.clock = Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2))
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        compose.mainClock.advanceTimeBy(5_000)
        assertEquals(listOf("Mac"), prompts.map { it.text })
        waitFor(hasText("Continue"))
    }

    @Test
    fun aFailedCancellationKeepsTheButtonSelected() {
        limit()
        press("Continue then")
        waitFor(hasText("Continue then") and isSelected())
        app.sends.isFull = true
        press("Continue then")
        waitFor(hasText("Phone is full, not saved"))
        compose.onNodeWithText("Continue then").assertIsDisplayed().assertIsSelected()
        compose.onNodeWithText("Try again").assertDoesNotExist()
        save("limit-cancellation-failed")
        app.sends.isFull = false
        press("Continue then")
        compose.onNodeWithText("Continue then").assertIsNotSelected()
        waitUntilGone(hasText("Phone is full, not saved"))
        assertEquals(0, prompts.size)
    }

    @Test
    fun anOverdueOfflinePlanCanStillBeCancelled() {
        limit()
        press("Continue then")
        waitFor(hasText("Continue then") and isSelected())
        compose.runOnIdle { app.cloud.isOnline = false }
        app.clock = Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2))
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Usage limit reached"))
        compose.onNodeWithText("Continue then").assertIsSelected()
        press("Continue then")
        waitFor(hasText("Continue"))
        compose.runOnIdle { app.cloud.isOnline = true }
        compose.mainClock.advanceTimeBy(5_000)
        assertEquals(0, prompts.size)
    }

    @Test
    fun aLongSideChatSurvivesTwoModelChangesAndARestart() = retrySideChat(140_000)

    @Test
    fun anOversizeSideChatKeepsTheEndAndBothFilesOnBothAttempts() = retrySideChat(270_000)

    private fun retrySideChat(size: Int) {
        val prefix = "<context_handoff from=\"Work\" kind=\"side_chat\">\n"
        val end = "Conclusion\n</context_handoff>\n\nUser message:\nReview both"
        val words = prefix + "## Assistant\n\n" + "x".repeat(size) + end
        val files =
            WireJson.parseToJsonElement(
                """[{"name":"a.png","kind":"image","mimeType":"image/png","diskPath":".context/a.png"},
                {"name":"b.txt","kind":"file","mimeType":"text/plain","diskPath":".context/b.txt"}]""",
            )
        app.cloud.say(
            chat,
            SampleMessages.person("Review both", "start", "failed", attachments = files, retryText = words),
            SampleMessages.failure("start", "model-unavailable"),
        )
        open()
        press("Choose a model")
        press("Sonnet 5.6")
        app.waitUntil { prompts.isNotEmpty() && chat.state == LiveState.Working }
        val first = prompts.single()
        assertEquals(JsonPrimitive("claude-sonnet-5-6"), first.body["model"])
        assertEquals("Continue", first.shown)
        if (size < 256 * 1024) {
            assertEquals(true, first.text == words)
        } else {
            assertEquals(true, first.text.startsWith(prefix))
            assertEquals(true, "Earlier messages were omitted" in first.text)
            assertEquals(true, "Conclusion" in first.text)
            assertEquals(true, first.text.endsWith(end.substringAfter("Conclusion")))
        }
        compose.runOnIdle {
            first.state = "failed"
            val bubble = first.body.getValue("bubble") as JsonObject
            app.cloud.say(
                chat,
                SampleMessages.person(
                    first.shown,
                    first.id,
                    "failed",
                    attachments = first.attachments,
                    retryText = (bubble["retryText"] as? JsonPrimitive)?.content,
                ),
                SampleMessages.failure(first.id, "model-unavailable"),
            )
            app.cloud.status(chat, LiveState.Idle)
        }
        waitFor(hasText("Choose a model"))
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        press("Choose a model")
        press("Haiku 5.5")
        app.waitUntil { prompts.size == 2 }
        assertEquals(JsonPrimitive("claude-haiku-5-5"), prompts.last().body["model"])
        assertEquals(first.text.length, prompts.last().text.length)
        assertEquals(true, first.text == prompts.last().text)
        for (attempt in prompts) {
            assertEquals("Continue", attempt.shown)
            assertEquals(
                true,
                attempt.body
                    .toString()
                    .encodeToByteArray()
                    .size <= 256 * 1024,
            )
            val prompt = attempt.body.getValue("prompt").toString()
            assertEquals(true, ".context/a.png" in prompt && ".context/b.txt" in prompt)
        }
    }

    @Test
    fun aPhotoThatOnlyHistoryNamesNeedsToBeAttachedAgain() {
        val files = WireJson.parseToJsonElement("""[{"name":"a.png","mimeType":"image/png","kind":"image"}]""")
        val photo = SampleMessages.person("Look here", "photo", "failed", attachments = files)
        app.cloud.say(chat, photo, SampleMessages.failure("photo", null))
        open()
        press("Try again")
        field.assertTextContains("Look here")
        assertEquals(0, prompts.size)
        compose.onNodeWithText("Attach the files again").assertIsDisplayed()
    }

    @Test
    fun aNewModelGetsTheOriginalRequestButShowsContinue() {
        open()
        play("model")
        waitFor(hasText("Opus 5.6 isn’t available"))
        save("120")
        press("Choose a model")
        press("Sonnet 5.6")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("run the tests on both phones", prompts.single().text)
        assertEquals("Continue", prompts.single().shown)
    }

    private fun failedTurn(text: String): SampleMessage {
        val turn = SampleMessages.person(text, "start", "failed")
        return SampleMessage(turn.id, turn.kind) { at ->
            val body = turn.payload(at)
            val summary = body.getValue("turnSummary").jsonObject
            val run = buildJsonObject { put("speed", "off") }
            JsonObject(body + ("turnSummary" to JsonObject(summary + ("run" to run))))
        }
    }

    private fun limit(openChat: Boolean = true) {
        val failed = SampleMessages.failure("start", "rate-limited")
        val reset = System.currentTimeMillis() + 60_000L
        val limit =
            SampleMessage(failed.id, failed.kind) {
                JsonObject(failed.payload(it) + ("limitResetsAt" to JsonPrimitive(reset)))
            }
        app.cloud.say(chat, failedTurn("Resume later"), limit)
        if (openChat) open()
        waitFor(hasText("Usage limit reached"))
    }

    @Test
    fun theResetTimeComesBesideTheProvider() {
        var scheduled = 0

        fun restart() {
            val disk = AccountStore(compose.activity)
            runBlocking {
                disk.open(
                    AccountKey("alpha", SampleAccount.ID),
                    WireJson.decodeFromJsonElement(MeResponse.serializer(), SampleAccount.me()),
                )
            }
            app.disk = disk
            app.queue = DeliveryWork(disk) { scheduled++ }
            app.resetPhone()
            waitFor(hasText(workspace.name))
        }

        chat.speed = "fast"
        restart()
        limit()
        waitFor(hasText("Continue then"))
        compose.onNodeWithText("Continue then").assertIsDisplayed()
        save("117")
        press("Continue then")
        waitFor(hasText("Continue then") and isSelected())
        compose.onNodeWithText("Continue then").assertIsSelected()
        save("117-planned")
        assertEquals(0, prompts.size)
        app.clock = Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2))
        restart()
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Resume later", prompts.single().text)
        assertEquals(AUTOMATIC_ID, prompts.single().id)
        assertEquals(JsonPrimitive("fast"), prompts.single().body["speed"])
        restart()
        compose.mainClock.advanceTimeBy(65_000)
        assertEquals(1, prompts.size)
        assertEquals(0, scheduled)
    }

    @Test
    fun theResetArrivesWhileReadingTheChat() {
        var now = Instant.now()
        app.clock =
            object : Clock() {
                override fun getZone(): ZoneId = ZoneOffset.UTC

                override fun withZone(zone: ZoneId): Clock = this

                override fun instant(): Instant = now
            }
        app.resetPhone()
        waitFor(hasText(workspace.name))
        limit()
        press("Continue then")
        compose.onNodeWithText("Continue then").assertIsSelected()
        compose.runOnIdle { now = now.plusSeconds(120) }
        compose.mainClock.advanceTimeBy(65_000)
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Resume later", prompts.single().text)
    }

    @Test
    fun tappingAgainOrWritingCancelsThePlan() {
        limit()
        press("Continue then")
        compose.onNodeWithText("Continue then").assertIsSelected()
        press("Continue then")
        compose.onNodeWithText("Continue then").assertIsNotSelected()
        press("Continue then")
        write("Different")
        app.closeKeyboard()
        compose.onNodeWithText("Continue then").assertIsNotSelected()
        app.clock = Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2))
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Continue"))
        field.assertTextContains("Different")
        assertEquals(0, prompts.size)
    }

    @Test
    fun onlyManualContinuationWithoutTheGuard() {
        app.cloud.prompts.supportsWake = false
        limit()
        compose.onNodeWithText("Continue then").assertDoesNotExist()
        press("Continue")
        app.waitUntil { prompts.isNotEmpty() }
        assertNotEquals(AUTOMATIC_ID, prompts.single().id)
        assertEquals("Resume later", prompts.single().text)
    }

    @Test
    fun anExpiredChatStillOpensThePausedMessage() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Keep paused")
        app.closeKeyboard()
        waitFor(hasText("1 queued"))
        press("Stop the agent")
        app.waitUntil { chat.state == LiveState.Idle }
        waitFor(hasText("Paused after Stop"))

        play("expired")
        waitFor(hasText("This chat can’t go on"))
        compose.onNodeWithText("New chat").assertIsDisplayed()
        compose.onNodeWithText("1 message waits").assertIsDisplayed()
        card("session-expired-with-queue")
        press("1 message waits")
        waitFor(hasText("1 queued message"))
        waitFor(hasText("Keep paused"))
        compose.onNodeWithText("Keep paused").assertIsDisplayed()
        compose.onNodeWithText("Resume").assertIsDisplayed()
        press("More for this message")
        compose.onNodeWithText("Edit").assertIsDisplayed()
        press("Delete")

        waitFor(hasText("This chat can’t go on"))
        compose.onNodeWithText("1 message waits").assertDoesNotExist()
        compose.onNodeWithText("0 messages wait").assertDoesNotExist()
        press("New chat")
        waitFor(hasText("Plan, ask, build…"))
        assertEquals(listOf("First"), prompts.map { it.text })
    }

    @Test
    fun aLimitDoesNotResumeAPausedMessage() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Keep paused")
        app.closeKeyboard()
        val queued = hasText("Keep paused") and !hasSetTextAction()
        press("1 queued")
        waitFor(queued)
        press("1 queued message")
        waitFor(hasText("1 queued"))
        press("Stop the agent")
        app.waitUntil { chat.state == LiveState.Idle }
        waitFor(hasText("Paused after Stop"))
        compose.onNode(queued).assertIsDisplayed()
        limit(openChat = false)
        compose.onNodeWithText("Continue then").assertDoesNotExist()
        press("1 message waits")
        waitFor(queued)
        compose.onNodeWithText("Paused after Stop").assertIsDisplayed()
        compose.onNodeWithText("Resume").assertIsDisplayed()
        press("1 queued message")
        waitFor(hasText("Usage limit reached"))
        compose.mainClock.advanceTimeBy(65_000)
        compose.waitForIdle()
        assertEquals(listOf("First"), prompts.map { it.text })
        press("Continue")
        app.waitUntil { prompts.size >= 2 && chat.state == LiveState.Working }
        waitFor(hasText("Paused after Stop"))
        compose.onNode(queued).assertIsDisplayed()
        compose.onNodeWithText("Resume").assertIsDisplayed()
        assertEquals(listOf("First", "Resume later"), prompts.map { it.text })
        save("limit-still-paused")
    }

    @Test
    fun aReplacedTurnNeverGetsAnAutomaticRetry() {
        limit()
        press("Continue then")
        compose.runOnIdle {
            chat.takeOut("start")
            app.cloud.say(chat, SampleMessages.person("Replacement", "replacement", "completed"))
        }
        waitFor(hasText("Replacement"))
        app.clock = Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2))
        app.resetPhone()
        compose.mainClock.advanceTimeBy(65_000)
        compose.waitForIdle()
        assertEquals(0, prompts.size)
    }

    @Test
    fun aResetCannotStartAStoppedWorkspace() {
        limit()
        press("Continue then")
        compose.runOnIdle { app.cloud.sleep(workspace) }
        app.clock = Clock.offset(Clock.systemUTC(), Duration.ofMinutes(2))
        app.resetPhone()
        compose.mainClock.advanceTimeBy(65_000)
        compose.waitForIdle()
        assertEquals(0, prompts.size)
        assertEquals(0, app.cloud.requests.count { it.path.endsWith("/start") })
    }

    private fun compact(succeeds: Boolean) {
        workspace.fields["following"] = JsonNull
        app.resetPhone()
        waitFor(hasText(workspace.name))
        val failed = SampleMessages.failure("start", null)
        val long =
            SampleMessage(failed.id, failed.kind) {
                JsonObject(failed.payload(it) + ("code" to JsonPrimitive("contextWindowExceeded")))
            }
        app.cloud.say(chat, failedTurn("Make room"), long)
        open()
        waitFor(hasText("This chat is too long"))
        compose.onNodeWithText("Compact").assertIsDisplayed()
        if (!succeeds) save("121")
        val tool =
            SampleMessage("tool-room", "tool") { at ->
                buildJsonObject {
                    put("id", "tool-room")
                    put("kind", "tool")
                    put("toolCallId", "room")
                    put("toolKind", "compaction")
                    putJsonObject("rawInput") { put("trigger", "manual") }
                    put("title", "Compacting")
                    put("status", if (succeeds) "completed" else "failed")
                    put("createdAt", at)
                    if (!succeeds) putJsonObject("rawOutput") { put("error", "Compaction failed") }
                }
            }
        app.cloud.answers["AGENT_COMPACT"] = { app.cloud.say(chat, tool) }
        press("Compact")
    }

    @Test
    fun afterCompactUsesTheCurrentSpeed() {
        chat.speed = "fast"
        compact(succeeds = true)
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(JsonPrimitive("fast"), prompts.single().body["speed"])
        assertEquals(AUTOMATIC_ID, prompts.single().id)
    }

    @Test
    fun theOtherPhonesReplyAfterCompactWinsWithoutAnError() {
        var posts = 0
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = { request ->
            posts++
            assertEquals(JsonPrimitive(AUTOMATIC_ID), request.body["userMessageId"])
            val first = SampleMessages.person("From the other phone", AUTOMATIC_ID, "completed")
            chat.store(listOf(first), Instant.now())
            throw SampleRefusal(409, "prompt_conflict")
        }
        compact(succeeds = true)
        waitFor(hasText("From the other phone"))
        compose.mainClock.advanceTimeBy(10_000)
        compose.onNodeWithText("An earlier version arrived").assertDoesNotExist()
        compose.onNodeWithText("Send anyway").assertDoesNotExist()
        assertEquals(1, posts)
    }

    @Test
    fun aFailedCompactionCanBeTriedAgain() {
        compact(succeeds = false)
        waitFor(hasText("Couldn’t make room"))
        compose.onNodeWithText("Couldn’t make room").assertIsDisplayed()
        compose.onNodeWithText("Try again").assertIsDisplayed()
        save("043")
    }

    @Test
    fun puttingAwayAToolLastsInThisChat() {
        fun hint(id: String) =
            SampleMessage(id, "error_notice") { at ->
                buildJsonObject {
                    put("id", id)
                    put("kind", "error_notice")
                    put("createdAt", at)
                    put("severity", "warning")
                    put("recoverable", true)
                    put("code", "mcp-tool-call")
                    put("message", "Linear needs sign-in. Connect the server to continue.")
                    putJsonObject("cloud") {
                        put("source", "mcp")
                        put("serverId", "linear")
                        put("reason", "sign-in-required")
                    }
                }
            }
        val title = "Linear needs you to sign in"
        app.cloud.say(chat, SampleMessages.person("Find the issue", "first", "completed"), hint("first-warning"))
        open()
        waitFor(hasText(title))
        save("126")
        card("above-020")
        press("Close")
        waitUntilGone(hasText(title))
        app.cloud.say(
            chat,
            SampleMessages.person("Try again", "second", "completed"),
            hint("second-warning"),
            SampleMessages.agent("No issue found"),
        )
        waitFor(hasText("No issue found"))
        compose.onNodeWithText(title).assertDoesNotExist()
    }
}
