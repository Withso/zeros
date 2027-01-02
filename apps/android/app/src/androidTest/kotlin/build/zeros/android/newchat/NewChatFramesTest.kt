package build.zeros.android.newchat

import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.assertInk
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleContent
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.text
import build.zeros.android.session.OPTIONS
import build.zeros.android.session.above.AboveFlow
import build.zeros.android.session.agentOptions
import build.zeros.android.session.workspace.pendingQuestion
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CompletableDeferred
import build.zeros.design.ZerosColors
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class NewChatFramesTest : AboveFlow() {
    private val words = "write the release note for this"
    private val snapshots = workspace.chats[1]
    private val easing = workspace.chats[2]
    private val pending = "Which size first?"

    private fun otherChats() {
        compose.runOnIdle {
            app.cloud.say(snapshots, pendingQuestion(pending), at = snapshots.updatedAt)
            app.cloud.status(snapshots, LiveState.Waiting)
            app.cloud.status(easing, LiveState.Working)
        }
        waitFor(hasText(easing.title) and hasStateDescription("Working"))
        compose.runOnIdle { app.cloud.status(easing, LiveState.Idle) }
        waitFor(hasText(easing.title) and hasStateDescription("Done"))
        waitFor(hasText(snapshots.title) and hasStateDescription("Needs input"))
    }

    private fun inOrder(vararg names: String) {
        val rows =
            names.map {
                compose
                    .onNodeWithText(it)
                    .assertIsDisplayed()
                    .fetchSemanticsNode()
                    .boundsInRoot
            }
        assertTrue(rows.zipWithNext().all { (above, below) -> above.bottom <= below.top })
    }

    private fun save(name: String) {
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), name)
    }

    private val message = hasText(words) and !hasSetTextAction()

    private fun startChat() {
        press("New chat")
        waitFor(hasContentDescription("Close"))
        app.keyboard = 281.dp
        waitFor(hasText("Opus 5.6"))
    }

    @Test
    fun fromTheWorkspaceTitleToTheAgentMenu() {
        val unavailable = agentOptions(workspace.id, cursor = false).getValue("agents").jsonArray
        val cursor = unavailable.single { it.jsonObject.text("id") == "cursor" }
        app.cloud.routes[OPTIONS] = {
            val options = app.cloud.composer.options(workspace)
            val agents =
                options.getValue("agents").jsonArray.map {
                    if (it.jsonObject.text("id") == "cursor") cursor else it
                }
            JsonObject(options + ("agents" to JsonArray(agents)))
        }
        open()
        actionsBelow("All 51 tests pass.")
        press(workspace.name)
        waitFor(hasText("New chat"))
        otherChats()
        compose.onNodeWithText(chat.title).assertIsSelected()
        inOrder(chat.title, snapshots.title, easing.title, "Release note", "New chat", "All chats")
        save("new-055")
        startChat()
        save("new-056")
        press("Opus 5.6")
        press("Claude Code")
        waitFor(hasText("Not set up", substring = true))
        save("new-058")
    }

    @Test
    fun writingWhileAnotherChatStartsWork() {
        open()
        press(workspace.name)
        startChat()
        write(words)
        save("new-057")
        compose.runOnIdle { app.cloud.status(chat, LiveState.Working) }
        waitFor(hasText("“Working rows” works in the same files."))
        compose.onNode(hasContentDescription("Send")).assertIsEnabled()
        save("new-059")
    }

    @Test
    fun aSentMessageComesAtOnce() {
        open()
        press(workspace.name)
        startChat()
        write(words)
        compose.mainClock.autoAdvance = false
        compose.onNodeWithContentDescription("Send").performClick()
        repeat(20) {
            compose.onNodeWithText("No messages yet").assertDoesNotExist()
            compose.mainClock.advanceTimeByFrame()
        }
        compose.mainClock.autoAdvance = true
        waitFor(message)
    }

    @Test
    fun aSentMessageKeepsItsPlaceWhenTheServerHasIt() {
        val isHere = CompletableDeferred<Unit>()
        val route = "POST /v1/cloud-v2/workspaces/{id}/prompts"
        val take = app.cloud.routes.getValue(route)
        app.cloud.routes[route] = {
            isHere.await()
            take(it)
        }
        open()
        press(workspace.name)
        startChat()
        write(words)
        press("Send")
        waitFor(message)
        assertEquals(0, app.cloud.prompts.sent.size)
        val place = compose.onNode(message).getUnclippedBoundsInRoot()
        isHere.complete(Unit)
        waitFor(hasText("Thinking"))
        assertEquals(place, compose.onNode(message).getUnclippedBoundsInRoot())
    }

    @Test
    fun writingWhileAsleep() {
        open(app.cloud.asleep)
        press("More")
        startChat()
        write(words)
        save("new-060")
        assertEquals(WorkspaceState.Stopped, app.cloud.asleep.state)
    }

    private fun startReleaseNote() {
        workspace.chats = workspace.chats.dropLast(1)
        open()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Working) }
        press(workspace.name)
        startChat()
        waitFor(hasText("“Working rows” works in the same files."))
    }

    private fun allChats(first: String?) {
        press(workspace.name)
        press("All chats")
        waitFor(hasText("Chats and messages…"))
        waitFor(hasText(chat.title))
        if (first != null) waitFor(hasText(first))
        otherChats()
        waitFor(hasText(pending))
        compose.onNodeWithText(snapshots.title).assertTextEquals(snapshots.title, pending)
        compose.onNodeWithText(chat.title).assertTextEquals(chat.title)
        compose.onNodeWithText("New chat").assertDoesNotExist()
        val names = listOfNotNull(first, chat.title, snapshots.title, easing.title)
        val rows = hasAnyAncestor(hasScrollToIndexAction()) and hasClickAction()
        assertEquals(names.size, compose.onAllNodes(rows).fetchSemanticsNodes().count { it.layoutInfo.isPlaced })
        inOrder(*names.toTypedArray())
    }

    @Test
    fun theFirstMessageAndBothWorkingChats() {
        app.cloud.chats.suggestedTitle = "Write release note"
        startReleaseNote()
        send(words)
        app.closeKeyboard()
        app.keyboard = 0.dp
        waitFor(hasText("zeros · Write release note"))
        press("More")
        press("Rename")
        field.performTextReplacement("Release note")
        press("Save")
        waitFor(hasText("zeros · Release note"))
        waitFor(hasContentDescription("Stop the agent"))
        val reading = SampleMessages.running("git diff", "Read the changes", "", isDone = false)
        compose.runOnIdle { app.cloud.say(prompts.single().chat, reading) }
        waitFor(hasText("Reading the changes"))
        inOrder(words, "Reading the changes")
        save("new-061")
        allChats("Release note")
        waitFor(hasText(chat.title) and hasStateDescription("Working"))
        waitFor(hasText("Release note") and hasStateDescription("On screen, Working"))
        compose.onNodeWithText("Release note").assertIsSelected().assertTextEquals("Release note")
        save("new-062")
    }

    private fun closeAndShowChats(draft: String? = null) {
        press("Close")
        app.keyboard = 0.dp
        waitFor(hasText("zeros · Working rows"))
        allChats(draft)
        compose.onNode(hasText(chat.title) and hasStateDescription("On screen, Working")).assertIsSelected()
        if (draft != null) assertDraftWithPen(draft)
    }

    private fun assertDraftWithPen(draft: String) {
        val row = compose.onNode(hasStateDescription("Unsent draft")).assertIsDisplayed().assertTextEquals(draft)
        val image = row.captureToImage().toPixelMap()
        // The pen reaches past the dot at the lower left and upper right of the icon.
        with(row.fetchSemanticsNode().layoutInfo.density) {
            val radius = 2.dp.roundToPx()
            for (side in listOf(-1, 1)) {
                val x = (26 + side * 5).dp.roundToPx()
                val y = image.height / 2 - (side * 5).dp.roundToPx()
                val ink =
                    (x - radius..x + radius).any { i ->
                        (y - radius..y + radius).any { j -> image[i, j].luminance() > .2f }
                    }
                assertTrue(ink)
            }
            // As on Home.
            row.captureToImage().assertInk(ZerosColors.fg2, right = 40.dp.roundToPx())
        }
    }

    @Test
    fun leavingAnEmptyChat() {
        startReleaseNote()
        closeAndShowChats()
        compose.onNode(hasStateDescription("Unsent draft")).assertDoesNotExist()
        save("new-063")
    }

    @Test
    fun leavingAWrittenChat() {
        startReleaseNote()
        write(words)
        closeAndShowChats(words)
        save("new-064")
    }

    private fun openLoaderChat(expired: Boolean) {
        val now = Instant.now()
        val content = SampleContent(now)
        val turn = if (expired) "failed" else "completed"
        val question = SampleMessages.person("how does the run stream loader work on iOS?", turn = turn)
        val messages =
            if (expired) {
                content.firstTurn() + SampleMessages.failure(question.id, "session-expired")
            } else {
                content.redesign()
            }
        val source = SampleChat(chat.id, chat.title, now, listOf(question) + messages.drop(1))
        workspace.chats = listOf(source) + workspace.chats.drop(1)
        open()
    }

    @Test
    fun holdingAnEarlierAnswer() {
        openLoaderChat(expired = false)
        actionsBelow("All 51 tests pass.")
        val answer = hasText("Cycle:", substring = true)
        waitFor(answer)
        compose.onNode(answer).performTouchInput { longClick() }
        waitFor(hasText("Side chat from here"))
        inOrder("Copy", "Select text", "Share", "Side chat from here", "Details")
        save("new-065")
    }

    private fun planMenu() {
        val plan =
            """
            ## Working rows use the run stream

            1. Use the run stream for working rows in [ActivityLead.swift](/workspace/ios/ActivityLead.swift)
            2. Match the easing of the desktop
            3. Make the snapshots again
            4. Update the design gallery and its test

            Not touched: the start animation and pull to refresh.
            """.trimIndent()
        val prompt = SampleMessages.person("plan the run stream change before touching code", turn = "running")
        val source = SampleChat(chat.id, chat.title, Instant.now(), listOf(prompt))
        workspace.chats = listOf(source) + workspace.chats.drop(1)
        val execution = "execution-${source.id}"
        val request =
            WireJson
                .parseToJsonElement(
                    """
                    {"type":"AGENT_PERMISSION_REQUEST","permissionId":"plan","request":{
                    "sessionId":"session-${source.id}","executionId":"$execution","allowLocalPolicies":false,
                    "nativeRequestId":"plan","toolCall":{"toolCallId":"plan","nativeToolCallId":"plan",
                    "title":"ExitPlanMode","kind":"switch_mode",
                    "status":"pending","rawInput":{"plan":${JsonPrimitive(plan)}}},
                    "options":[{"optionId":"allow_once","kind":"allow_once","name":"Allow once"},
                    {"optionId":"reject_once","kind":"reject_once","name":"Deny"}]}}
                    """,
                ).jsonObject
        open()
        app.waitUntil { app.cloud.isConnected(workspace) }
        compose.runOnIdle {
            app.cloud.status(source, LiveState.Waiting)
            app.cloud.ask(source, request)
        }
        val step = hasText("Update the design gallery", substring = true)
        waitFor(hasText("Plan ready for review"))
        waitFor(step)
        val body =
            compose
                .onNode(step)
                .assertIsDisplayed()
                .fetchSemanticsNode()
                .boundsInRoot
        val card = compose.onNodeWithText("Plan ready for review").fetchSemanticsNode().boundsInRoot
        assertTrue(body.bottom <= card.top)
        press("More choices")
        waitFor(hasText("Implement in new chat"))
        val menu = hasAnyAncestor(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "More choices"))
        for (action in listOf("Approve", "Implement in new chat")) {
            compose.onNode(menu and hasText(action)).assertIsDisplayed().assertIsEnabled()
        }
    }

    @Test
    fun implementingAPlan() {
        planMenu()
        save("new-066-menu")
    }

    private fun expiredChat() {
        openLoaderChat(expired = true)
        waitFor(hasText("This chat can’t go on"))
        compose.onNodeWithText("New chat").assertIsDisplayed()
        actionsBelow("Cycle:")
        if (app.fontScale < 1f) {
            // One line needs a low card, which stands as close to the field as every other.
            val line = compose.onNodeWithText("This chat can’t go on").getUnclippedBoundsInRoot()
            val field = compose.onNodeWithContentDescription("Add photos or files").getUnclippedBoundsInRoot()
            val apart = (field.top + field.bottom - line.top - line.bottom) / 2
            assertEquals(55f, apart.value, .6f)
        }
    }

    private fun actionsBelow(lastWords: String) {
        val text = hasText(lastWords, substring = true)
        waitFor(text)
        val answer = compose.onNode(text).assertIsDisplayed()
        compose.onNodeWithText("files changed", substring = true).assertDoesNotExist()
        for (label in listOf("Copy", "Share")) {
            val button = hasContentDescription(label)
            waitFor(button)
            val bounds =
                compose
                    .onNode(button)
                    .assertIsDisplayed()
                    .fetchSemanticsNode()
                    .boundsInRoot
            assertTrue(bounds.top >= answer.fetchSemanticsNode().boundsInRoot.bottom)
        }
    }

    @Test
    fun anExpiredChat() {
        expiredChat()
        save("new-067")
    }

    @Test
    fun theTitleMenuForAViewer() {
        workspace.canWrite = false
        app.resetPhone()
        press(workspace.name)
        waitFor(hasText("View only"))
        press(workspace.name)
        waitFor(hasText("All chats"))
        compose.onNodeWithText("New chat").assertDoesNotExist()
        save("new-069")
    }

    @Test
    fun writingAndLeavingADraftInLargeText() {
        app.fontScale = 2f
        startReleaseNote()
        write(words)
        save("new-059-large")
        closeAndShowChats(words)
        save("new-064-large")
    }

    @Test
    fun implementingAPlanInLargeText() {
        app.fontScale = 2f
        planMenu()
        save("new-066-menu-large")
    }

    @Test
    fun anExpiredChatInLargeText() {
        app.fontScale = 2f
        expiredChat()
        save("new-067-large")
    }
}
