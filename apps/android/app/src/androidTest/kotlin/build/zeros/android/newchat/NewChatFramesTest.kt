package build.zeros.android.newchat

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleContent
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.text
import build.zeros.android.session.OPTIONS
import build.zeros.android.session.above.AboveFlow
import build.zeros.android.session.agentOptions
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class NewChatFramesTest : AboveFlow() {
    private val words = "write the release note for this"

    private fun save(name: String) {
        compose.mainClock.advanceTimeBy(600)
        Screenshots.save(compose.pictureWithDialogs(), name)
    }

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
        press(workspace.name)
        waitFor(hasText("New chat"))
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

    private fun allChats() {
        press(workspace.name)
        press("All chats")
        waitFor(hasText("Chats and messages…"))
        waitFor(hasText(chat.title))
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
        save("new-061")
        allChats()
        waitFor(hasText(chat.title) and hasStateDescription("Working"))
        waitFor(hasText("Release note") and hasStateDescription("On screen, Working"))
        save("new-062")
    }

    private fun closeAndShowChats() {
        press("Close")
        app.keyboard = 0.dp
        waitFor(hasText("zeros · Working rows"))
        allChats()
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
        closeAndShowChats()
        waitFor(hasText(words) and hasStateDescription("Unsent draft"))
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
        val answer = hasText("Cycle:", substring = true)
        waitFor(answer)
        compose.onNode(answer).performTouchInput { longClick() }
        waitFor(hasText("Side chat from here"))
        compose.onNodeWithText("Details").assertIsDisplayed()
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
        val source = SampleChat(chat.id, chat.title, Instant.now(), listOf(prompt, SampleMessages.agent(plan)))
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
        waitFor(step)
        compose.onNode(step).assertIsDisplayed()
        press("More choices")
        waitFor(hasText("Implement in new chat"))
    }

    @Test
    fun implementingAPlan() {
        planMenu()
        save("new-066")
    }

    private fun expiredChat() {
        openLoaderChat(expired = true)
        waitFor(hasText("This chat can’t go on"))
        compose.onNodeWithText("New chat").assertIsDisplayed()
        for (label in listOf("Copy", "Share")) {
            val button = hasContentDescription(label)
            waitFor(button)
            compose.onNode(button).assertIsDisplayed()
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
        closeAndShowChats()
        waitFor(hasText(words) and hasStateDescription("Unsent draft"))
        save("new-064-large")
    }

    @Test
    fun implementingAPlanInLargeText() {
        app.fontScale = 2f
        planMenu()
        save("new-066-large")
    }

    @Test
    fun anExpiredChatInLargeText() {
        app.fontScale = 2f
        expiredChat()
        save("new-067-large")
    }
}
