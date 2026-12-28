package build.zeros.android.session.above

import android.content.Intent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.composer.OtherApp
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.composer.add
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WaitingUploadTest : AboveFlow() {
    private val otherApp =
        OtherApp(
            InstrumentationRegistry
                .getInstrumentation()
                .targetContext.cacheDir
                .resolve("waiting-files"),
        )

    init {
        app.resolver = otherApp.resolver
    }

    private val home get() = (app.home.place.value as AccountPlace.Inside).home

    private fun tick() {
        compose.mainClock.advanceTimeBy(25_000)
        compose.waitForIdle()
    }

    private val texts get() = prompts.map { it.text }

    private fun upload(
        id: String = chat.id,
        quote: Boolean = false,
        retry: Boolean = false,
    ): () -> Unit {
        val op = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var retried = false
        var finish: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { f ->
            if (f.text("op") != "attachment.write") {
                op(f)
            } else if (retry && !retried) {
                retried = true
                val write = app.cloud.operations.getValue("attachment.write")
                app.cloud.operations["attachment.write"] = { _, _ -> throw SampleRefusal(503, "BUSY") }
                op(f)
                app.cloud.operations["attachment.write"] = write
            } else {
                finish = { op(f) }
            }
        }
        if (id == chat.id && !quote) {
            val file = otherApp.offer(ByteArray(4000), "notes.md", "text/markdown")
            val share =
                Intent(Intent.ACTION_SEND)
                    .setType("text/markdown")
                    .putExtra(Intent.EXTRA_STREAM, file.uri)
                    .putExtra(Intent.EXTRA_SHORTCUT_ID, "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/$id")
            compose.runOnUiThread { app.share.take(share) }
            waitFor(hasText("notes.md"))
            write("Read this")
        } else {
            // A phone-only chat has no share shortcut.
            val copy =
                compose.activity.noBackupFilesDir
                    .resolve("accounts/sample/one/notes.md")
            copy.parentFile!!.mkdirs()
            copy.writeText("What we said")
            val file =
                TileContent.File(
                    copy.name,
                    "text/markdown",
                    copy.length(),
                    copy.path,
                )
            val address = home.chats.open(workspace.id, id).address
            compose.runOnIdle {
                app.drafts.change(address) {
                    val draft = Draft(Words("Read this")).add(Tile("one", file)).draft
                    if (quote) draft.add(Tile("quote", TileContent.Quote("answer", "Check this"))).draft else draft
                }
            }
        }
        press("Send")
        app.closeKeyboard()
        if (retry) compose.mainClock.advanceTimeBy(4_000)
        app.waitUntil { finish != null }
        return {
            compose.runOnIdle {
                app.cloud.answers["WORKSPACE_REQUEST"] = op
                finish!!()
            }
            tick()
        }
    }

    @Test
    fun stopBeforeUpload() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        val finish = upload()
        press("Stop the agent")
        app.waitUntil { chat.state == LiveState.Idle }
        finish()
        assertEquals(listOf("First"), texts)
        waitFor(hasText("Paused after Stop"))
        press("Resume")
        app.waitUntil { prompts.size == 2 }
        assertEquals(listOf("First", "Read this"), texts)
    }

    @Test
    fun closeBeforeUpload() {
        open()
        val finish = upload()
        press("More")
        compose
            .onNodeWithText("Close chat")
            .performScrollTo()
            .performClick()
        compose.mainClock.advanceTimeBy(1800)
        compose.waitForIdle()
        assertTrue(chat.isArchived)
        finish()
        assertTrue(chat.isArchived && texts.isEmpty())
        checkDraft(chat.id)
    }

    @Test
    fun deleteBeforeUpload() {
        open()
        val finish = upload()
        val rooms = home.rooms.open(workspace.id)
        var posts = 0
        app.cloud.routes["POST /v1/cloud-v2/workspaces/{id}/prompts"] = {
            posts++
            throw SampleRefusal(409, "conversation_deleted")
        }
        app.cloud.chats.delete(chat)
        compose.runOnIdle {
            CoroutineScope(Dispatchers.Main).launch { rooms.refresh() }
        }
        compose.mainClock.advanceTimeBy(3000)
        compose.waitForIdle()
        assertTrue(rooms.state.value.room(chat.id) == null)
        finish()
        assertEquals(0, posts)
        val recovered =
            app.drafts.unsent.value.keys
                .single()
        assertTrue(
            rooms.state.value
                .room(recovered.chatId)
                ?.isNew == true,
        )
        field.assertTextContains("Read this")
        compose.runOnIdle {
            CoroutineScope(Dispatchers.Main).launch { rooms.refresh() }
        }
        tick()
        checkDraft(recovered.chatId)
        assertEquals(setOf(recovered), app.drafts.unsent.value.keys)
        assertEquals(0, posts)
    }

    @Test
    fun newClose() {
        open()
        val id = home.rooms.open(workspace.id).start()
        waitFor(hasText("Plan, ask, build…"))
        val finish = upload(id)
        press("More")
        compose
            .onNodeWithText("Close chat")
            .performScrollTo()
            .performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Delete and close").assertIsDisplayed().performClick()
        compose.mainClock.advanceTimeBy(1200)
        compose.onNodeWithText("Undo", useUnmergedTree = true).performClick()
        finish()
        val rows =
            home
                .desk(workspace.id, id)
                .sender.state.value.rows
        assertTrue(texts.isEmpty() && rows.isEmpty())
        checkDraft(id)
    }

    @Test
    fun theWaitingWordsAreNotAnApprovalNote() = approve("")

    @Test
    fun laterTypingStaysInTheFieldAfterApproval() = approve(" Keep it")

    @Test
    fun withdrawingSendMakesTheDraftAvailableToTheOpenPlanAgain() {
        open()
        val finish = upload()
        play("plan")
        waitFor(hasText("Plan ready for review"))
        compose.onNodeWithText("Approve").assertIsDisplayed()
        press("Waits for the upload")
        compose.onNodeWithText("Approve with note").assertIsDisplayed()
        finish()
        assertTrue(texts.isEmpty())
    }

    private fun approve(later: String) {
        open()
        val finish = upload()
        play("plan")
        waitFor(hasText("Plan ready for review"))
        if (later.isNotEmpty()) field.performTextInput(later)
        compose.onNodeWithText("Approve").assertIsDisplayed()
        press("Approve")
        waitUntilGone(hasText("Plan ready for review"))
        field.assertTextContains("Read this$later")
        finish()
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        tick()
        assertEquals(listOf("Read this"), texts)
        field.assertTextContains(later)
    }

    @Test
    fun closedElsewhere() {
        open()
        val finish = upload()
        val rooms = home.rooms.open(workspace.id)
        compose.runOnIdle {
            chat.isArchived = true
            CoroutineScope(Dispatchers.Main).launch { rooms.refresh() }
        }
        compose.mainClock.advanceTimeBy(3000)
        compose.waitForIdle()
        assertTrue(
            rooms.state.value
                .room(chat.id)
                ?.isClosed == true,
        )
        finish()
        assertTrue(chat.isArchived && texts.isEmpty())
        checkDraft(chat.id)
    }

    private fun checkDraft(id: String) {
        val entry =
            app.drafts.all.value.entries
                .single { it.key.chatId == id }
        assertEquals("Read this", entry.value.words.text)
        val tile = entry.value.tiles.single()
        assertEquals("notes.md", (tile.content as TileContent.File).name)
        assertTrue(tile.state is TileState.Ready)
    }

    @Test
    fun stoppedUploadWithQuoteAndRetryKeepsEarlierMessagesPaused() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Queued")
        waitFor(hasText("Queued") and !hasSetTextAction())
        val finish = upload(quote = true, retry = true)
        press("Stop the agent")
        app.waitUntil { chat.state == LiveState.Idle }
        finish()
        assertEquals(listOf("First"), texts)
        val sender = home.desk(workspace.id, chat.id).sender
        assertTrue(sender.state.value.isPaused)
        assertEquals(2, sender.state.value.rows.size)
        press("Resume")
        app.waitUntil { prompts.size == 2 }
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 3 }
        assertEquals(listOf("First", "Queued", "Read this"), texts)
        assertTrue("chat-selection-" in prompts.last().body.toString())
    }

    @Test
    fun sendNowMovesOnlyTheQueuedMessage() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Queued")
        waitFor(hasText("Queued") and !hasSetTextAction())
        val finish = upload()
        press("More for this message")
        press("Send now")
        app.waitUntil { prompts.size == 2 }
        finish()
        assertEquals(listOf("First", "Queued"), texts)
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        tick()
        assertEquals(listOf("First", "Queued", "Read this"), texts)
    }

    @Test
    fun sleepingDuringUploadLeavesTheDraft() {
        open()
        val finish = upload()
        compose.runOnIdle { app.cloud.sleep(workspace) }
        val address = home.chats.open(workspace.id, chat.id).address
        app.waitUntil {
            app.drafts[address]
                .tiles
                .singleOrNull()
                ?.state == TileState.Waiting
        }
        compose.runOnIdle { app.cloud.wake(workspace) }
        app.waitUntil { app.cloud.isConnected(workspace) }
        finish()
        app.waitUntil {
            app.drafts[address]
                .tiles
                .singleOrNull()
                ?.state is TileState.Ready
        }
        assertTrue(texts.isEmpty())
        checkDraft(chat.id)
    }

    @Test
    fun restartWhileWaitingRestoresTheFieldWithoutSending() {
        open()
        val finish = upload()
        tick()
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        finish()
        checkDraft(chat.id)
        assertTrue(texts.isEmpty())
        field.assertTextContains("Read this")
    }
}
