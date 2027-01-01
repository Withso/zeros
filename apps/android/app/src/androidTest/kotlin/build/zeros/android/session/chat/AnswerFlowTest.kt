package build.zeros.android.session.chat

import android.content.Intent
import android.view.ActionMode
import android.view.Menu
import android.view.Window
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnySibling
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextInputSelection
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleContent
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.text
import build.zeros.android.session.above.AboveFlow
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.live.LiveState
import build.zeros.core.send.SendQueueChange
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.Base64
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(AndroidJUnit4::class)
class AnswerFlowTest : AboveFlow() {
    private val prefix =
        "<context_handoff from=\"Work\" kind=\"side_chat\">\nEarlier words\n</context_handoff>\n\nUser message:\n"
    private var bar: ActionMode? = null
    private val otherApp =
        OtherApp(
            InstrumentationRegistry
                .getInstrumentation()
                .targetContext.cacheDir
                .resolve("answer-files"),
        )

    init {
        app.resolver = otherApp.resolver
    }

    @Before
    fun watchSelection() {
        compose.runOnUiThread {
            val window = compose.activity.window
            val previous = window.callback
            window.callback =
                object : Window.Callback by previous {
                    override fun onActionModeStarted(mode: ActionMode) {
                        bar = mode
                        previous.onActionModeStarted(mode)
                    }

                    override fun onActionModeFinished(mode: ActionMode) {
                        if (bar == mode) bar = null
                        previous.onActionModeFinished(mode)
                    }
                }
        }
    }

    private fun hold(
        words: String,
        nearStart: Boolean = false,
    ) {
        val message = hasText(words, substring = true) and !hasSetTextAction()
        waitFor(message)
        compose.onNode(message).performTouchInput {
            longClick(Offset(minOf(centerX, 68.dp.toPx()), if (nearStart) 16.dp.toPx() else centerY))
        }
        waitFor(hasText("Select text"))
    }

    private fun select(): Menu {
        press("Select text")
        app.waitUntil { bar != null }
        return checkNotNull(bar).menu
    }

    private fun Menu.labels() = List(size()) { getItem(it).title.toString() }

    private fun addToChat(narrow: (() -> Unit)? = null) {
        select()
        narrow?.invoke()
        app.waitUntil { bar != null }
        val menu = checkNotNull(bar).menu
        val labels = menu.labels()
        assertEquals(listOf("Add to chat", "Share"), labels.takeLast(2))
        compose.runOnUiThread {
            assertTrue(menu.performIdentifierAction(menu.getItem(labels.indexOf("Add to chat")).itemId, 0))
        }
        app.waitUntil { bar == null }
    }

    private fun lastFile(): JsonObject {
        val parts =
            prompts
                .single()
                .body
                .getValue("prompt")
                .jsonArray
        return parts
            .last()
            .jsonObject
            .getValue("resource")
            .jsonObject
    }

    private fun picture(name: String) {
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(
            compose
                .onAllNodes(isRoot())
                .onFirst()
                .captureToImage()
                .asAndroidBitmap(),
            name,
        )
    }

    @Test
    fun aQuoteGoesAboveWhatWasAlreadyWritten() {
        val quote = "with the same timing"
        val start = listOf(SampleMessages.person("Which timing?"), SampleMessages.agent("It moves $quote every time."))
        val now = Instant.now()
        val sample =
            SampleChat(UUID.randomUUID().toString(), "Working rows", now, start + SampleContent(now).redesign())
        workspace.chats = listOf(sample) + workspace.chats
        open()
        write("why not the timing of the phone")
        field.performTextInputSelection(TextRange(4))
        app.closeKeyboard()
        val history = compose.onAllNodes(hasScrollToIndexAction()).onFirst()
        waitFor(hasText("All 51", substring = true))
        history.performScrollToIndex(0)
        hold(quote)
        addToChat {
            compose.onNodeWithText(quote, substring = true).selectWords("with", "timing")
        }
        field.assertIsFocused().performTextInput("?")
        field.assertTextContains("why not the timing of the phone?")
        compose.onNodeWithText("Quote from this chat").assertIsDisplayed()
        compose.runOnIdle { app.keyboard = 281.dp }
        compose.waitForIdle()
        repeat(3) {
            history.performTouchInput { swipeUp() }
            compose.waitForIdle()
        }
        compose.onNodeWithText("All 51", substring = true).assertIsDisplayed()
        val tile = compose.onNodeWithText("Quote from this chat").getUnclippedBoundsInRoot()
        assertTrue(tile.top < 510.dp)
        picture("composer-022-answer")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        val prompt = prompts.single()
        assertEquals("why not the timing of the phone?", prompt.text)
        val file = lastFile()
        assertEquals("text/plain", file.text("mimeType"))
        assertTrue(checkNotNull(file.text("uri")).substringAfterLast('/').startsWith("chat-selection-"))
        assertEquals(quote, Base64.getDecoder().decode(file.text("blob")).decodeToString())
    }

    private fun printed(words: String): Rect {
        val line = compose.onNodeWithText(words, useUnmergedTree = true).assertIsDisplayed()
        val layouts = mutableListOf<TextLayoutResult>()
        line.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(layouts)) }
        val layout = layouts.single()
        assertFalse(layout.hasVisualOverflow)
        val bounds = line.fetchSemanticsNode().boundsInRoot
        assertEquals(layout.size.height.toFloat(), bounds.height, 0f)
        return bounds
    }

    @Test
    fun twoQuotesKeepThePrintedWordsAndLineBreaks() {
        app.cloud.say(
            chat,
            SampleMessages.person("First"),
            SampleMessages.agent("**Bold words**\n\nMore words"),
            SampleMessages.person("Second"),
            SampleMessages.agent("Second answer"),
            SampleMessages.person("Last"),
            SampleMessages.agent("A later answer"),
        )
        open()
        hold("Bold words")
        val first = compose.onNodeWithText("Bold words", useUnmergedTree = true)
        val top = first.getUnclippedBoundsInRoot().top
        addToChat()
        app.closeKeyboard()
        assertEquals(top, first.getUnclippedBoundsInRoot().top)
        val newest = compose.onNodeWithContentDescription("Go to the newest message").assertIsDisplayed()
        val bold = printed("Bold words")
        val more = printed("More words")
        assertTrue(bold.bottom <= more.top)
        assertTrue(more.bottom <= newest.fetchSemanticsNode().boundsInRoot.top)
        Screenshots.save(compose.pictureWithDialogs(), "quote-reading-place")
        newest.performClick()
        compose.waitForIdle()
        newest.assertDoesNotExist()
        val second = printed("Second answer")
        val last = printed("A later answer")
        assertTrue(second.bottom <= last.top)
        val tile = compose.onNodeWithText("Quote from this chat").assertIsDisplayed()
        assertTrue(last.bottom <= tile.fetchSemanticsNode().boundsInRoot.top)
        Screenshots.save(compose.pictureWithDialogs(), "quote-at-end")
        hold("Second answer")
        addToChat()
        send("Compare")
        app.waitUntil { prompts.isNotEmpty() }
        val parts =
            prompts
                .single()
                .body
                .getValue("prompt")
                .jsonArray
        val files =
            parts.drop(1).map {
                val file = it.jsonObject.getValue("resource").jsonObject
                Base64.getDecoder().decode(file.text("blob")).decodeToString()
            }
        assertEquals(listOf("Bold words\nMore words", "Second answer"), files)
    }

    @Test
    fun theInvisibleBreaksInsideALongWordDoNotTravel() {
        val word = "W".repeat(1_020)
        app.cloud.say(chat, SampleMessages.person("Today"), SampleMessages.agent("Label $word"))
        open()
        hold("Label WWW")
        addToChat()
        send("How many?")
        app.waitUntil { prompts.isNotEmpty() }
        val file = lastFile()
        assertTrue("Label $word" == Base64.getDecoder().decode(file.text("blob")).decodeToString())
    }

    @Test
    fun aQuoteReturnsToTheAnswerAfterNewerMessagesFillThePage() {
        val quote = "A distant answer"
        app.cloud.say(chat, SampleMessages.person("Today"), SampleMessages.agent(quote))
        open()
        hold(quote)
        addToChat()
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(app.cloud.asleep.name))
        app.cloud.say(chat, *SampleScenes.history(turns = 500))
        open()
        waitFor(hasText("answer 499"))
        compose.onNodeWithText(quote).assertDoesNotExist()
        compose.onNodeWithText("“$quote”").performClick()
        app.waitUntil { compose.onNodeWithText(quote).isDisplayed() }
    }

    @Test
    fun onlyAWriterCanQuoteOrBranch() {
        val other = app.cloud.viewOnly
        app.cloud.say(other.chats.first(), SampleMessages.agent("Only read this"))
        compose.onNodeWithText(other.name).performClick()
        hold("Only read this")
        compose.onNodeWithText("Side chat from here").assertDoesNotExist()
        val labels = select().labels()
        assertTrue("Share" in labels)
        assertFalse("Add to chat" in labels)
    }

    @Test
    fun aSideChatKnowsOnlyThroughTheHeldAnswerAndOnlyOnItsFirstSend() {
        val now = Instant.now()
        val question = SampleMessages.person("how does the run stream loader work on iOS?", turn = "completed")
        val rows = listOf(question) + SampleContent(now).redesign().drop(1)
        val source = SampleChat(UUID.randomUUID().toString(), "Working rows", now, rows)
        workspace.chats = listOf(source) + workspace.chats
        open()
        hold("Cycle:", nearStart = true)
        compose.onNodeWithText("Details").assertIsDisplayed()
        picture("session-024-first-answer")
        compose.onNodeWithText("Side chat from here").assertIsDisplayed().performClick()
        waitFor(hasText("Plan, ask, build…"))
        assertTrue(prompts.isEmpty())
        compose.onNodeWithText("Cycle:", substring = true).assertDoesNotExist()
        compose.runOnIdle { app.cloud.say(source, SampleMessages.agent("An even later answer")) }
        send("How long?")
        app.waitUntil { prompts.isNotEmpty() }
        val first = prompts.single()
        assertTrue(first.chat !== source)
        assertEquals("claude", first.body.text("agentId"))
        assertEquals("claude-opus-5-6", first.body.text("model"))
        assertEquals("high", first.body.text("effort"))
        assertEquals("bypass", first.body.text("permissionMode"))
        assertEquals("How long?", first.shown)
        assertTrue(first.text.startsWith("<context_handoff from=\"Working rows\" kind=\"side_chat\">"))
        assertTrue("how does the run stream loader work" in first.text)
        assertTrue("1,520 ms for a full pass" in first.text)
        assertFalse("match the desktop easing" in first.text)
        assertFalse("An even later answer" in first.text)
        assertTrue(first.text.endsWith("</context_handoff>\n\nUser message:\nHow long?"))
        waitFor(hasText("How long?") and !hasSetTextAction())
        compose.onNodeWithText("context_handoff", substring = true).assertDoesNotExist()
        app.waitUntil { first.chat.state == LiveState.Working }
        compose.runOnIdle {
            app.cloud.say(first.chat, SampleMessages.agent("A short while"))
            app.cloud.status(first.chat, LiveState.Idle)
        }
        waitFor(hasText("A short while"))
        send("And why?")
        app.waitUntil { prompts.size == 2 }
        assertEquals("And why?", prompts.last().text)
    }

    @Test
    fun anIncompletePageSaysWhatIsMissingAndStillFitsTheRequest() {
        app.cloud.say(chat, *SampleScenes.history(turns = 500))
        val long = "💡".repeat(2_100)
        repeat(16) { app.cloud.say(chat, SampleMessages.person("Question $it"), SampleMessages.agent(long)) }
        app.cloud.say(chat, SampleMessages.person("Next"), SampleMessages.agent("Keep this answer"))
        open()
        hold("Keep this answer")
        press("Side chat from here")
        waitFor(hasText("Plan, ask, build…"))
        send("How about this?")
        app.waitUntil { prompts.isNotEmpty() }
        val prompt = prompts.single()
        assertTrue(
            prompt.body
                .toString()
                .encodeToByteArray()
                .size <= 256 * 1024,
        )
        assertTrue("Earlier messages were omitted" in prompt.text)
        assertTrue("Keep this answer" in prompt.text)
        assertEquals("How about this?", prompt.shown)
    }

    private fun choosePlan() {
        press("Opus 5.6")
        press("Full access")
        press("Plan, Reads and plans, changes nothing")
    }

    @Test
    fun aSideChatCanBranchAgainWithoutRepeatingTheEarlierHandoff() {
        open()
        field.performClick()
        choosePlan()
        app.closeKeyboard()
        hold("Cycle:")
        press("Side chat from here")
        waitFor(hasText("What should the agent plan?"))
        send("What next?")
        app.waitUntil { prompts.firstOrNull()?.chat?.state == LiveState.Working }
        val first = prompts.single()
        assertEquals("plan", first.body.text("permissionMode"))
        compose.runOnIdle {
            app.cloud.say(first.chat, SampleMessages.agent("Try a shorter cycle"))
            app.cloud.status(first.chat, LiveState.Idle)
        }
        hold("Try a shorter cycle")
        press("Side chat from here")
        waitUntilGone(hasText("Try a shorter cycle"))
        send("Show me")
        app.waitUntil { prompts.size == 2 }
        val second = prompts.last()
        assertTrue(second.chat !== first.chat)
        assertTrue("What next?" in second.text)
        assertTrue("Try a shorter cycle" in second.text)
        assertFalse("1,520 ms for a full pass" in second.text)
    }

    @Test
    fun theFirstMessageCanComeBackToTheFieldAndBeChangedInTheQueue() {
        open()
        hold("Cycle:")
        press("Side chat from here")
        waitFor(hasText("Plan, ask, build…"))
        app.sends.isFull = true
        send("How long?")
        waitFor(hasText("Phone is full, not saved"))
        field.assertTextContains("How long?")
        app.sends.isFull = false
        compose.runOnIdle { app.cloud.isOnline = false }
        press("Send")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        compose.onNodeWithText("context_handoff", substring = true).assertDoesNotExist()
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.assertTextContains("How long?").performTextReplacement("How often?")
        press("Save")
        waitUntilGone(hasText("Editing queued message"))
        assertTrue(prompts.isEmpty())
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.isNotEmpty() }
        val first = prompts.single()
        assertTrue("1,520 ms for a full pass" in first.text)
        assertFalse("How long?" in first.text)
        assertEquals("How often?", first.shown)
        assertEquals(
            first.text,
            first.body
                .getValue("bubble")
                .jsonObject
                .text("retryText"),
        )
    }

    @Test
    fun aLongBranchFitsAgainAfterEditingAndRetryingOnThisPhone() {
        val answer = "💡".repeat(2_100)
        repeat(18) { app.cloud.say(chat, SampleMessages.person("Earlier $it"), SampleMessages.agent(answer)) }
        app.cloud.say(chat, SampleMessages.person("Next"), SampleMessages.agent("Keep this conclusion"))
        open()
        branch("Keep this conclusion")
        compose.runOnIdle { app.cloud.isOnline = false }
        send("Original")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("Changed")
        press("Save")
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.firstOrNull()?.chat?.state == LiveState.Working }
        val first = prompts.single()
        val before = first.body.toString()
        assertTrue(before.encodeToByteArray().size <= 256 * 1024)
        assertTrue("Keep this conclusion" in first.text)
        assertEquals("Changed", first.shown)
        compose.runOnIdle {
            first.state = "failed"
            app.cloud.say(
                first.chat,
                SampleMessages.person(
                    first.shown,
                    first.id,
                    "failed",
                    retryText =
                        first.body
                            .getValue("bubble")
                            .jsonObject
                            .text("retryText"),
                ),
                SampleMessages.failure(first.id, null),
            )
            app.cloud.status(first.chat, LiveState.Idle)
        }
        press("Try again")
        app.waitUntil { prompts.size == 2 }
        val retry = prompts.last()
        assertTrue(
            retry.body
                .toString()
                .encodeToByteArray()
                .size <= 256 * 1024,
        )
        assertEquals("Changed", retry.shown)
        assertTrue("Keep this conclusion" in retry.text)
        assertTrue(first.id != retry.id)
        assertTrue(before == first.body.toString())
    }

    @Test
    fun retryFromAnotherPhoneKeepsPrivateWordsOutOfTheField() {
        interruptedSideChat("Inspect @file", prefix + "Inspect /folder/file", cutOff = false)
        compose.runOnIdle { app.cloud.isOnline = false }
        press("Try again")
        waitFor(hasText("Waiting for connection"))
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.assertTextContains("Inspect @file")
        field.performTextReplacement("Inspect again")
        press("Save")
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Inspect again", prompts.single().shown)
        assertEquals(prefix + "Inspect again", prompts.single().text)
    }

    private fun interruptedSideChat(
        shown: String,
        retry: String,
        cutOff: Boolean,
    ) {
        val turn = if (cutOff) "completed" else "failed"
        val message = SampleMessages.person(shown, turn = turn, retryText = retry)
        if (cutOff) {
            val stopped =
                SampleMessage(message.id, message.kind) { at ->
                    val row = message.payload(at)
                    val summary = row.getValue("turnSummary").jsonObject + ("stopReason" to JsonPrimitive("max_tokens"))
                    JsonObject(row + ("turnSummary" to JsonObject(summary)))
                }
            app.cloud.say(chat, stopped, SampleMessages.agent("Part one"))
        } else {
            app.cloud.say(chat, message, SampleMessages.failure(message.id, null))
        }
        open()
        waitFor(hasText(if (cutOff) "Continue" else "The agent stopped"))
    }

    @Test
    fun continuingALongSideChatFromAnotherPhoneFitsAndShowsOnlyContinue() = repeatLongSideChat(true)

    @Test
    fun retryingALongSideChatFromAnotherPhoneFitsAndShowsOnlyTheQuestion() = repeatLongSideChat(false)

    private fun repeatLongSideChat(cutOff: Boolean) {
        val history = "## User\n\n" + "💡".repeat(70_000) + "\n\n## Assistant\n\nThe conclusion"
        val words = "Inspect @file"
        interruptedSideChat(words, prefix.replace("Earlier words", history) + "Inspect /folder/file", cutOff)
        press(if (cutOff) "Continue" else "Try again")
        app.waitUntil { prompts.isNotEmpty() }
        val result = prompts.single()
        assertTrue(
            result.body
                .toString()
                .encodeToByteArray()
                .size <= 256 * 1024,
        )
        assertEquals(if (cutOff) "Continue" else words, result.shown)
        assertTrue("The conclusion" in result.text)
        assertTrue(result.text.endsWith("Inspect /folder/file"))
        assertEquals(cutOff, result.text.startsWith("Continue the interrupted request"))
        compose.onNodeWithText("context_handoff", substring = true).assertDoesNotExist()
    }

    @Test
    fun aSideChatOnTheMacCanBeOpenedAndBranchedOnThePhone() {
        val side =
            SampleChat(
                UUID.randomUUID().toString(),
                "Timing",
                Instant.now(),
                listOf(
                    SampleMessages.person("Try again", turn = "completed", retryText = prefix + "Try again"),
                    SampleMessages.agent("I will"),
                ),
                sideOf = chat.id,
            )
        workspace.chats = listOf(side) + workspace.chats
        open()
        compose.onNodeWithText("zeros · Timing").assertIsDisplayed()
        hold("I will")
        press("Side chat from here")
        waitFor(hasText("Plan, ask, build…"))
        send("When?")
        app.waitUntil { prompts.isNotEmpty() }
        val first = prompts.single()
        assertTrue("Try again" in first.text && "I will" in first.text)
        assertFalse("Earlier words" in first.text)
    }

    @Test
    fun editingTheFirstMessageFromAnotherDeviceKeepsItsContextHidden() {
        app.cloud.say(
            chat,
            SampleMessages.person("Try again", retryText = prefix + "Try again"),
            SampleMessages.agent("I will"),
        )
        open()
        waitFor(hasText("I will"))
        compose.onNodeWithText("Earlier words", substring = true).assertDoesNotExist()
        hold("Try again")
        press("Edit and send again")
        field.assertTextContains("Try again").performTextReplacement("Use this")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(prefix + "Use this", prompts.single().text)
        assertEquals("Use this", prompts.single().shown)
    }

    private fun branch(words: String = "Cycle:") {
        hold(words)
        press("Side chat from here")
        waitUntilGone(hasText(words, substring = true))
        waitFor(hasSetTextAction())
        compose.waitForIdle()
    }

    @Test
    fun bothOfflineQuestionsKeepPlan() {
        open()
        field.performClick()
        choosePlan()
        app.closeKeyboard()
        branch()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("My first")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        send("My second")
        app.closeKeyboard()
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.firstOrNull()?.chat?.state == LiveState.Working }
        compose.runOnIdle { app.cloud.status(prompts.first().chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 2 }
        assertEquals(listOf("plan", "plan"), prompts.map { it.body.text("permissionMode") })
    }

    @Test
    fun anUnavailableAgentRequiresAChoiceBeforeSharingHistory() {
        val route = "GET /v1/cloud-v2/workspaces/{id}/agent-options"
        val get = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = { request ->
            val options = get(request)
            val offered = options.getValue("agents").jsonArray.filter { it.jsonObject.text("id") == "codex" }
            JsonObject(options + ("agents" to kotlinx.serialization.json.JsonArray(offered)))
        }
        open()
        branch()
        send("Stay with my agent")
        app.closeKeyboard()
        app.waitUntil {
            prompts.isNotEmpty() ||
                compose.onAllNodesWithText("Choose an agent").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(prompts.isEmpty())
        press("Choose an agent")
        press("Codex")
        press("Save")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("codex", prompts.single().body.text("agentId"))
        assertTrue("1,520 ms" in prompts.single().text)
    }

    @Test
    fun wordsAndAQuoteAddedDuringUploadStayInTheField() = finishUpload("New question")

    @Test
    fun retypingTheSameStartDuringUploadKeepsTheWholeSentence() = finishUpload("Already approved again")

    @Test
    fun appendingDuringUploadLeavesOnlyTheNewWords() = finishUpload(" second question", append = true)

    private fun finishUpload(
        next: String,
        append: Boolean = false,
    ) {
        val write = app.cloud.operations.getValue("attachment.write")
        val uploading = AtomicBoolean()
        app.cloud.operations["attachment.write"] = { _, _ ->
            uploading.set(true)
            throw SampleRefusal(503, "BUSY")
        }
        val file = otherApp.offer(ByteArray(4000), "sample.md", "text/markdown")
        val id = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}"
        val receive =
            Intent(Intent.ACTION_SEND)
                .setType("text/markdown")
                .putExtra(Intent.EXTRA_STREAM, file.uri)
                .putExtra(Intent.EXTRA_SHORTCUT_ID, id)
        compose.runOnUiThread { app.share.take(receive) }
        waitFor(hasText("Cycle:", substring = true))
        app.waitUntil { uploading.get() && compose.onNodeWithText("sample.md").isDisplayed() }
        write("Already approved")
        press("Send")
        app.closeKeyboard()
        hold("Cycle:")
        addToChat()
        compose.onNodeWithText("Quote from this chat").assertIsDisplayed()
        assertEquals(0, prompts.size)
        if (append) {
            field.performTextInput(next)
        } else {
            field.performTextReplacement("")
            field.performTextReplacement(next)
        }
        compose.runOnIdle { app.cloud.operations["attachment.write"] = write }
        compose.mainClock.advanceTimeBy(4000)
        compose.waitForIdle()
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Already approved", prompts.single().shown)
        field.assertTextContains(next)
        compose.onNodeWithText("Quote from this chat").assertIsDisplayed()
        assertFalse(
            "Added quote left without a new Send",
            prompts.any { it.body.toString().contains("chat-selection-") },
        )
    }

    @Test
    fun aBranchDoesNotReleaseAQueuedEdit() {
        open()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("Old queued words")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("New unsaved words")
        app.closeKeyboard()
        branch()
        compose.runOnIdle { app.cloud.isOnline = true }
        compose.mainClock.advanceTimeBy(3500)
        compose.waitForIdle()
        assertFalse(
            "The edit was cancelled and the previous version left",
            prompts.any { it.text == "Old queued words" },
        )
    }

    @Test
    fun aQueuedEditSurvivesAColdStart() = restartEdit(false)

    @Test
    fun anEditHoldsTheOldWordsEvenWhenTheQueueWriteFailed() = restartEdit(true)

    private fun restartEdit(fail: Boolean) {
        open()
        branch()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("Do not send the old wording")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        holdWaitingMessage()
        app.sends.isFull = fail
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("My new wording")
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(1500)
        compose.waitForIdle()
        app.resetPhone()
        app.sends.isFull = false
        compose.runOnIdle { app.cloud.isOnline = true }
        waitFor(hasText(workspace.name))
        open()
        compose.mainClock.advanceTimeBy(1400)
        compose.waitForIdle()
        assertEquals(0, prompts.size)
        assertTrue(
            "Replacement missing after restart",
            compose.onAllNodesWithText("My new wording", substring = true).fetchSemanticsNodes().isNotEmpty(),
        )
        field.assertTextContains("My new wording")
        press("Save")
        app.closeKeyboard()
        waitUntilGone(hasText("Editing queued message"))
        press("Resume")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("My new wording", prompts.single().shown)
        assertTrue("1,520 ms" in prompts.single().text)
    }

    @Test
    fun theFirstRevisionSurvivesAColdStart() {
        open()
        branch()
        send("My initial")
        app.waitUntil { prompts.firstOrNull()?.chat?.state == LiveState.Working }
        compose.runOnIdle {
            app.cloud.say(prompts.first().chat, SampleMessages.agent("Follow on"))
            app.cloud.status(prompts.first().chat, LiveState.Idle)
        }
        app.closeKeyboard()
        waitFor(hasText("Follow on"))
        hold("My initial")
        press("Edit and send again")
        field.performTextReplacement("Revision of the first turn")
        field.performClick()
        choosePlan()
        waitFor(hasText("Plan"))
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(1500)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        compose.mainClock.advanceTimeBy(1500)
        compose.waitForIdle()
        assertTrue(
            "Pending re-edit disappeared",
            app.drafts.all.value.values
                .any { it.words.text.contains("Revision of the first turn") } ||
                compose
                    .onAllNodesWithText(
                        "Revision of the first turn",
                        substring = true,
                    ).fetchSemanticsNodes()
                    .isNotEmpty(),
        )
        press("Send")
        app.waitUntil { prompts.size == 2 }
        assertEquals("plan", prompts.last().body.text("permissionMode"))
        assertEquals("Revision of the first turn", prompts.last().shown)
    }

    @Test
    fun aStalledQueueWriteLeavesADurableDraft() {
        open()
        branch()
        write("When storage stalls")
        compose.mainClock.advanceTimeBy(1500)
        compose.waitForIdle()
        app.sends.isStuck = true
        press("Send")
        app.closeKeyboard()
        compose.mainClock.advanceTimeBy(1500)
        compose.waitForIdle()
        app.resetPhone()
        app.sends.isStuck = false
        waitFor(hasText(workspace.name))
        open()
        compose.mainClock.advanceTimeBy(1500)
        compose.waitForIdle()
        assertTrue(
            "Draft and queue both lost",
            prompts.any { it.shown == "When storage stalls" } ||
                app.drafts.all.value.values
                    .any { it.handoff != null && it.words.text == "When storage stalls" },
        )
    }

    @Test
    fun deletingTheOnlyQueuedMessageKeepsTheHistory() {
        open()
        branch()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("Discard this")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        holdWaitingMessage()
        press("Delete")
        waitFor(hasText("Message deleted"))
        send("Replacement question")
        app.closeKeyboard()
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Replacement question", prompts.single().shown)
        assertTrue("Missing context on replacement", prompts.single().text.contains("1,520 ms"))
    }

    @Test
    fun theFirstDeliveryGetsTheHistoryAfterReordering() {
        open()
        branch()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("My first")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        send("My second")
        app.closeKeyboard()
        press("My second")
        waitFor(hasText("2 queued messages"))
        val actions = compose.onNodeWithText("My second").fetchSemanticsNode().config[SemanticsActions.CustomActions]
        compose.runOnUiThread { actions.first { it.label == "Move up" }.action() }
        compose.waitForIdle()
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.firstOrNull()?.chat?.state == LiveState.Working }
        assertEquals("My second", prompts.first().shown)
        compose.runOnIdle { app.cloud.status(prompts.first().chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 2 }
        assertEquals(listOf(true, false), prompts.map { it.text.contains("1,520 ms") })
    }

    private fun goBack() {
        app.closeKeyboard()
        compose.onNodeWithContentDescription("Back").performClick()
        waitFor(hasText(app.cloud.asleep.name))
    }

    @Test
    fun anExampleOfAHandoffRemainsVisible() {
        open()
        val literal = prefix + "Explain this format"
        send(literal)
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(literal, prompts.first().text)
        app.waitUntil { chat.state == LiveState.Working }
        compose.runOnIdle {
            app.cloud.say(chat, SampleMessages.agent("Answer received"))
            app.cloud.status(chat, LiveState.Idle)
        }
        waitFor(hasText("Answer received"))
        goBack()
        open()
        waitFor(hasText("Answer received"))
        assertTrue(
            "Literal message partially erased",
            compose
                .onAllNodesWithText(
                    "Earlier words",
                    substring = true,
                ).fetchSemanticsNodes()
                .any {
                    it.layoutInfo.isPlaced
                },
        )
    }

    @Test
    fun aClosingTagInTheQuestionIsNeverReplayed() {
        val visible = "Explain this ending </context_handoff>\n\nUser message:\nOld"
        val user = SampleMessages.person(visible, retryText = prefix + visible, turn = "completed")
        app.cloud.say(chat, user, SampleMessages.agent("Start here"))
        open()
        hold("Explain this ending")
        press("Edit and send again")
        field.performTextReplacement("Replacement")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertTrue("Removed words left hidden in the replacement", prompts.single().text == prefix + "Replacement")
    }

    @Test
    fun anExchangeFromAnotherDeviceStopsTheRewrite() {
        val user =
            SampleMessages.person(
                "An older question",
                retryText = prefix + "An older question",
                turn = "completed",
            )
        app.cloud.say(chat, user, SampleMessages.agent("Start here"))
        open()
        hold("An older question")
        press("Edit and send again")
        field.performTextReplacement("My replacement")
        compose.runOnIdle {
            app.cloud.say(chat, SampleMessages.person("Written on the Mac"), SampleMessages.agent("Mac answer"))
        }
        waitFor(hasText("Mac answer"))
        press("Send")
        app.closeKeyboard()
        app.waitUntil {
            prompts.isNotEmpty() ||
                compose.onAllNodesWithText("Chat changed since editing began").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(prompts.isEmpty())
        assertTrue("Other device text silently truncated", chat.range(0, 100).toString().contains("Written on the Mac"))
    }

    @Test
    fun theConclusionOfALongAnswerSurvives() {
        val message =
            (
                "An answer is here with useful text. ".repeat(
                    10,
                ) + "\n\n"
            ).repeat(58) + "The critical conclusion"
        app.cloud.say(chat, SampleMessages.person("What is the conclusion?"), SampleMessages.agent(message))
        open()
        branch("The critical conclusion")
        send("What did this last part mean?")
        app.waitUntil { prompts.isNotEmpty() }
        assertTrue(
            "Unexpected size",
            prompts
                .single()
                .body
                .toString()
                .length < 60_000,
        )
        assertTrue("Lost the end of the held answer", prompts.single().text.contains("The critical conclusion"))
    }

    @Test
    fun aLongQuestionKeepsTheHandoff() = longQuestion(18_000)

    @Test
    fun aShorterQuestionKeepsTheSameAnswer() = longQuestion(17_400)

    private fun longQuestion(count: Int) {
        open()
        branch()
        val words = "word ".repeat(count).trim()
        field.performTextReplacement(words)
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertTrue("Visible words changed", prompts.single().shown == words)
        assertTrue("Entire context gone", prompts.single().text.contains("<context_handoff "))
        assertTrue("The held answer was lost", "1,520 ms" in prompts.single().text)
    }

    @Test
    fun largeTextKeepsBothQuoteLinesAndTheModeVisible() {
        app.cloud.say(chat, SampleMessages.person("Size"), SampleMessages.agent("Review words"))
        compose.runOnIdle { app.fontScale = 2f }
        open()
        hold("Review words")
        picture("session-024-big")
        compose.onNodeWithText("Side chat from here").assertIsDisplayed()
        addToChat()
        write("Can this still be read?")
        compose.runOnIdle { app.keyboard = 281.dp }
        picture("composer-022-big")
        val quote = compose.onNodeWithText("Quote from this chat").getUnclippedBoundsInRoot()
        assertTrue("Both lines must fit inside the tile", quote.bottom - quote.top > 64.dp)
        compose.onNodeWithText("Full access").assertIsNotDisplayed()
        press("Opus 5.6")
        compose.onNodeWithText("Full access").performScrollTo().performClick()
        val mode = hasText("Full access") and hasAnySibling(hasText("Changes files and runs commands"))
        compose
            .onNode(mode, useUnmergedTree = true)
            .performScrollTo()
            .assertIsDisplayed()
            .performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Quote from this chat").assertIsDisplayed()
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Can this still be read?", prompts.single().shown)
        assertEquals("Review words", Base64.getDecoder().decode(lastFile().text("blob")).decodeToString())
    }

    @Test
    fun editingOnlyTheWordingKeepsTheModeChosenWhenSent() {
        open()
        field.performClick()
        choosePlan()
        app.closeKeyboard()
        branch()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("My question")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        field.performClick()
        waitFor(hasText("Plan"))
        compose.onNodeWithText("Plan").performClick()
        compose.onAllNodesWithText("Changes files and runs commands", useUnmergedTree = true).onFirst().performClick()
        app.closeKeyboard()
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        field.performTextReplacement("More precise question")
        press("Save")
        waitUntilGone(hasText("Editing queued message"))
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("More precise question", prompts.single().shown)
        assertEquals("plan", prompts.single().body.text("permissionMode"))
    }

    @Test
    fun deletingAChatDuringAnEditSurvivesRestart() {
        closeWithUndo(edit = true)
        app.resetPhone()
        compose.runOnIdle { app.cloud.isOnline = true }
        waitFor(hasText(workspace.name))
        open()
        compose.onNodeWithText(workspace.name).performClick()
        waitFor(hasText("All chats"))
        if (compose.onAllNodesWithText("New chat").fetchSemanticsNodes().isEmpty()) return
        compose.onAllNodesWithText("New chat").onFirst().performClick()
        waitUntilGone(hasText("All chats"))
        compose.onNode(hasSetTextAction() and hasText("My abandoned edit")).assertDoesNotExist()
    }

    @Test
    fun undoRestoresTheSavedEditWithItsQueueEntry() {
        closeWithUndo(edit = true)
        assertTrue(
            runBlocking {
                app.store
                    .drafts(owner)
                    .values
                    .none { "My abandoned edit" in it }
            },
        )
        compose.onNodeWithText("Undo", useUnmergedTree = true).performClick()
        waitFor(hasText("Editing queued message"))
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("Editing queued message"))
        field.assertTextContains("My abandoned edit")
        assertTrue(prompts.isEmpty())
        assertEquals(1, runBlocking { app.sends.messages(owner).size })
    }

    private fun closeWithUndo(edit: Boolean = false) {
        open()
        branch()
        compose.runOnIdle { app.cloud.isOnline = false }
        send("Delete me")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        if (edit) {
            holdWaitingMessage()
            press("Edit")
            waitFor(hasText("Editing queued message"))
            field.performTextReplacement("My abandoned edit")
            app.closeKeyboard()
            app.waitUntil {
                runBlocking {
                    app.store
                        .drafts(owner)
                        .values
                        .any { "My abandoned edit" in it }
                }
            }
        }
        press("More")
        press("Close chat")
        press("Delete and close")
        waitFor(hasText("Chat closed"))
    }

    @Test
    fun closingDeletesBeforeUndoExpires() {
        closeWithUndo()
        app.resetPhone()
        compose.runOnIdle { app.cloud.isOnline = true }
        waitFor(hasText(workspace.name))
        open()
        compose.mainClock.advanceTimeBy(4000)
        compose.waitForIdle()
        assertTrue(prompts.isEmpty())
        assertTrue(runBlocking { app.sends.messages(owner).isEmpty() })
    }

    @Test
    fun undoBringsTheQuestionAndHistoryBackOnce() {
        closeWithUndo()
        compose.onNodeWithText("Undo", useUnmergedTree = true).performClick()
        waitFor(hasText("Waiting for connection"))
        app.resetPhone()
        compose.runOnIdle { app.cloud.isOnline = true }
        waitFor(hasText(workspace.name))
        open()
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Delete me", prompts.single().shown)
        assertTrue("1,520 ms" in prompts.single().text)
    }

    @Test
    fun aCommittedQuestionDoesNotReturnToTheField() {
        open()
        branch()
        write("Already in the queue")
        app.closeKeyboard()
        app.waitUntil {
            runBlocking {
                app.store
                    .drafts(owner)
                    .values
                    .any { "Already in the queue" in it }
            }
        }
        compose.runOnIdle {
            app.cloud.isOnline = false
            app.store.blockDraftClear = true
        }
        press("Send")
        waitFor(hasText("Waiting for connection"))
        app.resetPhone()
        app.store.blockDraftClear = false
        compose.runOnIdle { app.cloud.isOnline = true }
        waitFor(hasText(workspace.name))
        open()
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals("Already in the queue", prompts.single().shown)
        assertTrue(
            compose.onAllNodes(hasSetTextAction() and hasText("Already in the queue")).fetchSemanticsNodes().isEmpty(),
        )
        assertTrue(
            runBlocking {
                app.store
                    .drafts(owner)
                    .values
                    .none { "Already in the queue" in it }
            },
        )
    }

    private val owner = AccountKey("alpha", SampleAccount.ID)

    @Test
    fun anOlderOfflineCorrectionNeedsReviewBeforeRemovingHistory() {
        val original = UUID.randomUUID().toString()
        val correction = UUID.randomUUID().toString()
        val address = ChatAddress(WorkspaceAddress(Placement.Cloud, SampleAccount.ORGANIZATION, workspace.id), chat.id)
        val head = """{"order":["$correction"],"isPaused":false,"stoppedTurns":[],"readFrom":0}"""
        val row = """{"id":"$correction","content":{"text":"Older pending correction"},
            "options":{"agent":"claude","model":"claude-opus-5-6","effort":"high","permissionMode":"bypass"},
            "createdAt":1,"replaces":"$original"}"""
        runBlocking {
            assertTrue(
                app.sends.save(owner, address, SendQueueChange(head, mapOf(correction to row), emptySet())),
            )
        }
        app.cloud.say(
            chat,
            SampleMessages.person("Ancient question", original, turn = "completed"),
            SampleMessages.agent("Initial answer"),
            SampleMessages.person("Mac wrote this"),
            SampleMessages.agent("Mac reply"),
        )
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        app.waitUntil {
            prompts.isNotEmpty() ||
                compose.onAllNodesWithText("Chat changed since editing began").fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(prompts.isEmpty())
        assertTrue("Mac wrote this" in chat.range(0, 100).toString())
    }
}
