package build.zeros.android.session.above

import android.content.Intent
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.RoomState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.Base64

@RunWith(AndroidJUnit4::class)
class ChatVisitFlowTest : AboveFlow() {
    override val restoration by lazy { StateRestorationTester(compose) }
    private val other = app.cloud.asleep
    private val home get() = (app.home.place.value as AccountPlace.Inside).home
    private val target = "Docs cleanup"
    private val inside = "remove the pages that nothing links to"

    private fun add(name: String = target) {
        press("Add photos or files")
        compose.onAllNodesWithText("Another chat", useUnmergedTree = true)[0].performClick()
        waitFor(hasText("This workspace"))
        val inputs = compose.onAllNodes(hasSetTextAction())
        inputs[inputs.fetchSemanticsNodes().lastIndex].performTextInput(name.take(4))
        // The same row can already be in the unfiltered list, below the sheet's button.
        val row = hasText(name) and isToggleable()
        waitFor(row)
        waitUntilGone(isToggleable() and !hasText(name))
        compose.onNode(row).performClick().assertIsOn()
        waitFor(hasText("Add 1 chat") and isEnabled())
        press("Add 1 chat")
        waitUntilGone(hasText("Add 1 chat"))
        waitFor(hasText(name) and !isToggleable())
    }

    private fun visit() {
        open()
        write("original words")
        add()
        compose.onNodeWithText(target).performClick()
        waitFor(hasText(inside))
    }

    private fun returnBy(intent: Intent) {
        val id = "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}"
        compose.runOnUiThread { app.share.take(intent.putExtra(Intent.EXTRA_SHORTCUT_ID, id)) }
        compose.waitForIdle()
    }

    private val requested = CompletableDeferred<Unit>()

    private fun blockList(id: String): CompletableDeferred<Unit> {
        val route = "POST /v1/cloud-v2/workspaces/{id}/history"
        val read = app.cloud.routes.getValue(route)
        val gate = CompletableDeferred<Unit>()
        app.cloud.routes[route] = {
            if (id in it.path && it.body.text("op") == "chats.list") {
                requested.complete(Unit)
                gate.await()
            }
            read(it)
        }
        return gate
    }

    @Test
    fun backDoesNotWaitForTheOriginalRoomListAfterRestart() {
        visit()
        app.store.forgetRooms(workspace.id)
        val gate = blockList(workspace.id)
        app.resetPhone(restoration)
        waitFor(hasText(inside))
        compose.pressBack()
        app.waitUntil { requested.isCompleted }
        compose.onNodeWithText(inside).assertDoesNotExist()
        compose.onNodeWithText("original words").assertExists()
        gate.complete(Unit)
        waitFor(hasText("original words"))
    }

    @Test
    fun backCancelsATapWithNoRoomListYet() {
        open()
        write("still here")
        add()
        app.store.forgetRooms(other.id)
        val gate = blockList(other.id)
        app.resetPhone(restoration)
        waitFor(hasText("still here"))
        compose.onNodeWithText(target).performClick()
        app.waitUntil { requested.isCompleted }
        compose.pressBack()
        gate.complete(Unit)
        compose.waitForIdle()
        compose.onNodeWithText(inside).assertDoesNotExist()
    }

    @Test
    fun backInTheSameWorkspaceReturnsToTheOriginalChat() {
        open()
        write("keep this")
        val name = "Easing on the desktop"
        add(name)
        compose.onNodeWithText(name).performClick()
        waitFor(hasText("which easing does the loader have on the desktop?"))
        compose.pressBack()
        waitFor(hasText("keep this"))
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertSame(chat, prompts.single().chat)
    }

    @Test
    fun anExternalChoiceBeatsAnotherChatWaitingInThisWorkspace() {
        open()
        write("keep this")
        val name = "Easing on the desktop"
        add(name)
        compose.onNodeWithText(name).performClick()
        waitFor(hasText("which easing does the loader have on the desktop?"))
        compose.runOnIdle { app.cloud.status(workspace.chats[1], LiveState.Waiting) }
        val rooms = home.rooms.open(workspace.id)
        app.waitUntil {
            rooms.state.value
                .room(workspace.chats[1].id)
                ?.state == RoomState.NeedsYou
        }
        returnBy(Intent(Intent.ACTION_MAIN))
        compose.onNodeWithText("keep this").assertExists()
        write("new words")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        assertSame(chat, prompts.single().chat)
    }

    @Test
    fun shareToTheOriginalChatEndsTheVisit() {
        visit()
        returnBy(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "shared words"))
        write("follow up")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        val sent = prompts.single()
        assertSame(chat, sent.chat)
        for (words in listOf("original words", "shared words", "follow up")) assertTrue(words in sent.text)
        compose.onNodeWithText(inside).assertDoesNotExist()
    }

    @Test
    fun externalShortcutEndsTheVisitAndLeavesNoBackStack() {
        visit()
        returnBy(Intent(Intent.ACTION_MAIN))
        compose.onNodeWithText("original words").assertExists()
        app.closeKeyboard()
        compose.pressBack()
        compose.onNodeWithText(inside).assertDoesNotExist()
        compose.onNode(hasSetTextAction()).assertDoesNotExist()
    }

    @Test
    fun aRemovedWorkspaceGivesAnExplanation() {
        open()
        write("still here")
        add()
        compose.runOnIdle { app.cloud.delete(other) }
        app.waitUntil { other.id in home.ended.value }
        compose.onNodeWithText(target).performClick()
        compose.onNodeWithText("This chat is no longer available").assertExists()
        compose.onNodeWithText("still here").assertExists()
    }

    @Test
    fun renamingAChatReplacesItsTile() {
        open()
        write("read it")
        add()
        compose.runOnIdle { other.chats.single().title = "Revised manual" }
        add("Revised manual")
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        val files = checkNotNull(prompts.single().attachments).jsonArray
        assertEquals(1, files.size)
        assertTrue("revised-manual" in files.single().toString())
    }

    private fun sendChat() {
        open()
        write("read this chat")
        add()
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        waitFor(hasText("Send follow up"))
        compose.runOnIdle { app.cloud.prompts.finished(chat) }
        waitFor(hasText("read this chat") and !hasSetTextAction())
    }

    @Test
    fun anEditedMessageReadsTheChatAgain() {
        sendChat()
        compose.onNodeWithText("read this chat").performTouchInput { longClick() }
        press("Edit and send again")
        waitFor(hasText("Editing your message"))
        compose.onAllNodesWithText(target).assertCountEquals(2)
        compose.runOnIdle { app.cloud.say(other.chats.single(), SampleMessages.person("another point")) }
        field.performTextInput(" please")
        press("Send")
        app.waitUntil { prompts.size == 2 }
        val sent =
            prompts
                .last()
                .body
                .getValue("prompt")
                .jsonArray
        val resource = sent.firstNotNullOf { it.jsonObject["resource"] }.jsonObject
        val bytes = Base64.getDecoder().decode(checkNotNull(resource.text("blob")))
        assertTrue("another point" in bytes.decodeToString())
    }

    @Test
    fun historyWithoutAttachmentIdsKeepsTheSource() {
        sendChat()
        val sent = prompts.single()
        val files =
            JsonArray(checkNotNull(sent.attachments).jsonArray.map { JsonObject(it.jsonObject - "attachmentId") })
        compose.runOnIdle {
            app.cloud.say(chat, SampleMessages.person(sent.text, sent.id, "completed", attachments = files))
        }
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText("read this chat"))
        compose.onNodeWithText(target).performClick()
        waitFor(hasText(inside))
    }
}
