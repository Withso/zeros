package build.zeros.android.session.above

import android.content.Intent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.DeliveryWork
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.composer.OtherApp
import build.zeros.cloud.AccountStore
import build.zeros.core.MeResponse
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceState
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.composer.add
import build.zeros.core.home.AccountPlace
import build.zeros.core.live.LiveState
import build.zeros.core.send.needsDelivery
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException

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

    private val post = "POST /v1/cloud-v2/workspaces/{id}/prompts"
    private val history = "POST /v1/cloud-v2/workspaces/{id}/history"

    private fun shareOffline(withText: Boolean = true) {
        val file = otherApp.offer(ByteArray(4000), "notes.md", "text/markdown")
        val share =
            Intent(Intent.ACTION_SEND)
                .setType("text/markdown")
                .putExtra(Intent.EXTRA_STREAM, file.uri)
                .putExtra(Intent.EXTRA_SHORTCUT_ID, "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}")
        compose.runOnUiThread {
            app.cloud.isOnline = false
            app.share.take(share)
        }
        // Offline, the shortcut can't confirm the chat. Choose it from the saved list.
        val chooser = hasText("Add to a chat")
        waitFor(chooser)
        press(chat.title)
        waitUntilGone(chooser)
        waitFor(hasText("notes.md"))
        if (withText) write("Read this")
    }

    @Test
    fun anOfflineAttachmentAloneCanBeEditedByHoldingItsName() {
        open()
        shareOffline(withText = false)
        press("Send")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        waitFor(hasText("notes.md") and waitingMessage)
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        waitFor(hasText("notes.md"))
        field.assertTextContains("")
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun leavingWithAQueuedFileSchedulesTheOtherOrganization() {
        val other = "44444444-4444-4444-8444-444444444444"
        app.cloud.routes["GET /v1/me"] = { SampleAccount.me(other) }
        val account = AccountKey("alpha", SampleAccount.ID)
        var scheduled = 0
        val work = DeliveryWork(app.sends) { scheduled++ }
        app.queue = work
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        shareOffline()
        press("Send")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        assertEquals(1, scheduled)
        app.home.enter(other)
        app.waitUntil { home.organizationId == other }
        compose.waitForIdle()
        assertEquals(2, scheduled)
        app.resetPhone()
        app.waitUntil { (app.home.place.value as? AccountPlace.Inside)?.organization?.id == other }
        compose.runOnIdle { app.cloud.isOnline = true }
        val delivery =
            CoroutineScope(Dispatchers.IO).launch {
                work.drainAll(account, app.home, app.fields)
            }
        app.waitUntil { delivery.isCompleted }
        assertEquals(listOf("Read this"), texts)
        assertEquals(other, home.organizationId)
    }

    @Test
    fun noBytesLeaveAfterARemoteStop() = stoppedBeforeUpload(false)

    @Test
    fun noBytesLeaveAfterARemoteStopAndRestart() = stoppedBeforeUpload(true)

    @Test
    fun noBytesLeaveAfterTheVisibleTurnStopsWithNoCount() = stoppedBeforeUpload(false, missed = true)

    private fun stoppedBeforeUpload(
        restart: Boolean,
        missed: Boolean = false,
    ) {
        val restore = if (missed) missFirstRead() else null
        var bytes = 0
        val write = app.cloud.operations.getValue("attachment.write")
        app.cloud.operations["attachment.write"] = { workspace, args ->
            bytes +=
                java.util.Base64
                    .getDecoder()
                    .decode(args.text("base64").orEmpty())
                    .size
            write(workspace, args)
        }
        open()
        shareOffline()
        press("Send")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        if (restart) {
            app.resetPhone()
            waitFor(hasText(workspace.name))
            open()
        }
        compose.runOnIdle {
            restore?.invoke()
            if (!missed) receipt("mac", "Mac", "accepted")
            app.cloud.prompts.stop(chat)
            app.cloud.isOnline = true
        }
        tick()
        assertEquals(0, bytes)
        waitFor(hasText("Paused after Stop"))
        assertEquals(listOf("Mac"), texts)
        press("Resume")
        app.waitUntil { prompts.size == 2 }
        assertEquals(4000, bytes)
    }

    @Test
    fun theQueueWakesASleepingWorkspaceForAFile() {
        val asleep = app.cloud.asleep
        open(asleep)
        val file = otherApp.offer(ByteArray(4000), "notes.md", "text/markdown")
        val target = "cloud/${SampleAccount.ORGANIZATION}/${asleep.id}/${asleep.chats.first().id}"
        val share =
            Intent(Intent.ACTION_SEND)
                .setType("text/markdown")
                .putExtra(Intent.EXTRA_STREAM, file.uri)
                .putExtra(Intent.EXTRA_SHORTCUT_ID, target)
        compose.runOnUiThread { app.share.take(share) }
        waitFor(hasText("notes.md"))
        send("Read this")
        app.closeKeyboard()
        app.waitUntil { asleep.state == WorkspaceState.Starting }
        val start = app.cloud.requests.single { it.path.endsWith("/start") }
        assertEquals("0.0.0", start.body.text("expectedStopCount"))
        assertEquals(asleep.chats.first().id, start.body.text("chatId"))
        waitFor(hasText("Waiting for the workspace"))
        AboveStage(compose).screenshot("session-087")
        compose.runOnIdle { app.cloud.wake(asleep) }
        app.waitUntil { prompts.size == 1 }
        assertEquals(listOf("Read this"), texts)
        val sent = app.cloud.requests.single { it.route == post }
        assertEquals(start.body.text("expectedStopCount"), sent.body.text("expectedStopCount"))
    }

    @Test
    fun aFailedOfflineFileCanBeTriedAgainBeforeTheNextMessage() {
        open()
        shareOffline()
        press("Send")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        val write = app.cloud.operations.getValue("attachment.write")
        compose.runOnIdle {
            app.cloud.operations["attachment.write"] = { _, _ -> throw SampleRefusal(503, "BUSY") }
            app.cloud.isOnline = true
        }
        tick()
        waitFor(hasText("Couldn’t upload the files"))
        assertTrue(texts.isEmpty())
        compose.runOnIdle { app.cloud.operations["attachment.write"] = write }
        press("Try again")
        app.waitUntil { prompts.size == 1 }
        assertEquals(listOf("Read this"), texts)
    }

    @Test
    fun closingOnAnotherPhoneWhileOfflineKeepsTheQueuePaused() {
        open()
        shareOffline()
        press("Send")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        compose.runOnIdle {
            chat.isArchived = true
            app.cloud.isOnline = true
        }
        tick()
        assertTrue(chat.isArchived && prompts.isEmpty())
        assertTrue(
            home.senders
                .open(workspace.id, chat.id)
                .state.value.isPaused,
        )
    }

    @Test
    fun deletingAnOfflineFileLetsTheNextMessageGo() {
        open()
        shareOffline()
        press("Send")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        holdWaitingMessage()
        press("Edit")
        waitFor(hasText("Editing queued message"))
        waitFor(hasText("notes.md"))
        field.assertTextContains("Read this")
        field.performTextInput(" first")
        press("Save")
        app.closeKeyboard()
        waitFor(hasText("Waiting for connection"))
        holdWaitingMessage()
        press("Delete")
        waitFor(hasText("Message deleted"))
        send("Only this")
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.isNotEmpty() }
        tick()
        assertEquals(listOf("Only this"), texts)
    }

    @Test
    fun offlineFilesAndWordsLeaveInOrderAfterRestart() {
        val account = AccountKey("alpha", SampleAccount.ID)

        var scheduled = 0

        fun restart() {
            val disk = AccountStore(compose.activity)
            runBlocking {
                disk.open(
                    account,
                    WireJson.decodeFromJsonElement(MeResponse.serializer(), SampleAccount.me()),
                )
            }
            app.disk = disk
            app.queue = DeliveryWork(disk) { scheduled++ }
            app.resetPhone()
        }
        restart()
        waitFor(hasText(workspace.name))
        open()
        shareOffline()
        compose.runOnIdle { app.keyboard = 281.dp }
        AboveStage(compose).screenshot("composer-048")
        compose.runOnIdle { app.keyboard = 0.dp }
        app.closeKeyboard()
        press("Send")
        waitFor(hasText("Waiting for connection"))
        send("Then this")
        app.closeKeyboard()
        waitFor(hasText("Then this") and !hasSetTextAction())
        AboveStage(compose).screenshot("session-089")
        assertTrue(texts.isEmpty())
        assertEquals(1, scheduled)
        assertTrue(runBlocking { app.disk!!.needsDelivery(account, SampleAccount.ORGANIZATION) })
        restart()
        val work =
            CoroutineScope(Dispatchers.IO).launch {
                (app.queue as DeliveryWork).drain(account, SampleAccount.ORGANIZATION)
            }
        compose.runOnIdle { app.cloud.isOnline = true }
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(listOf("Read this"), texts)
        assertTrue(
            prompts
                .single()
                .attachments
                .toString()
                .contains("notes.md"),
        )
        compose.runOnIdle { app.cloud.status(chat, LiveState.Idle) }
        app.waitUntil { prompts.size == 2 }
        tick()
        app.waitUntil { work.isCompleted }
        assertTrue(!work.isCancelled)
        assertEquals(listOf("Read this", "Then this"), texts)
    }

    @Test
    fun aCloseJustBeforeCompletionDoesNotReopenTheChat() {
        open()
        val finish = upload()
        compose.runOnIdle { chat.isArchived = true }
        finish()
        assertTrue(chat.isArchived && texts.isEmpty())
        checkDraft(chat.id)
    }

    @Test
    fun aDeletionJustBeforeCompletionIsSeenWithoutANotice() {
        open()
        val finish = upload()
        var posts = 0
        app.cloud.routes[post] = {
            posts++
            throw SampleRefusal(409, "conversation_deleted")
        }
        compose.runOnIdle { app.cloud.chats.delete(chat) }
        finish()
        assertEquals(0, posts)
        val recovered =
            app.drafts.unsent.value.keys
                .single()
        assertTrue(recovered.chatId != chat.id)
        checkDraft(recovered.chatId)
        field.assertTextContains("Read this")
    }

    @Test
    fun aFailedListReadKeepsTheUploadWaiting() {
        open()
        val finish = upload()
        val read = app.cloud.routes.getValue(history)
        var offline = true
        var tries = 0
        app.cloud.routes[history] = {
            if (it.body.text("op") == "chats.list") {
                tries++
                if (offline) throw IOException("offline")
            }
            read(it)
        }
        finish()
        assertTrue(tries > 0)
        assertTrue(texts.isEmpty())
        field.performTextInput(" Later")
        compose.runOnIdle { offline = false }
        tick()
        app.waitUntil { prompts.isNotEmpty() }
        assertEquals(listOf("Read this"), texts)
        field.assertTextContains(" Later")
    }

    @Test
    fun aDeletedDraftDoesNotInterruptAnotherField() {
        open()
        val finish = upload()
        val rooms = home.rooms.open(workspace.id)
        val other = rooms.start()
        waitFor(hasText("Plan, ask, build…"))
        write("Keep writing")
        compose.runOnIdle {
            app.cloud.chats.delete(chat)
            CoroutineScope(Dispatchers.Main).launch { rooms.refresh() }
        }
        tick()
        finish()
        assertEquals(
            other,
            rooms.state.value.current
                ?.id,
        )
        field.assertTextContains("Keep writing").assertIsFocused()
        val recovered =
            app.drafts.unsent.value.keys
                .single { it.chatId != other }
        assertTrue(
            rooms.state.value
                .room(recovered.chatId)
                ?.isNew == true,
        )
        checkDraft(recovered.chatId)
    }

    @Test
    fun aDeletionAtPostRecoversTheFileOnce() {
        open()
        var posts = 0
        app.cloud.routes[post] = {
            posts++
            app.cloud.chats.delete(chat)
            throw SampleRefusal(409, "conversation_deleted")
        }
        val finish = upload()
        finish()
        val recovered =
            app.drafts.unsent.value.keys
                .single()
        assertTrue(recovered.chatId != chat.id)
        checkDraft(recovered.chatId)
        field.assertTextContains("Read this")
        assertTrue(
            home
                .desk(workspace.id, chat.id)
                .sender.state.value.rows
                .isEmpty(),
        )
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        tick()
        assertEquals(1, posts)
        assertEquals(setOf(recovered), app.drafts.unsent.value.keys)
        checkDraft(recovered.chatId)
    }

    @Test
    fun aDeletedQueueRecoversEveryUnsentMessageWithoutTakingFocus() {
        open()
        send("Sent")
        app.waitUntil { chat.state == LiveState.Working }
        send("One")
        send("Two")
        write("Three")
        val rooms = home.rooms.open(workspace.id)
        val other = rooms.start()
        waitFor(hasText("Plan, ask, build…"))
        write("Keep writing")
        compose.runOnIdle {
            app.cloud.chats.delete(chat)
            CoroutineScope(Dispatchers.Main).launch { rooms.refresh() }
        }
        tick()
        assertEquals(listOf("Sent"), texts)
        assertEquals(
            other,
            rooms.state.value.current
                ?.id,
        )
        field.assertTextContains("Keep writing").assertIsFocused()
        val drafts = app.drafts.unsent.value
        assertEquals(listOf("Keep writing", "One", "Three", "Two"), drafts.values.map { it.words }.sorted())
        assertTrue(
            drafts.keys.all {
                rooms.state.value
                    .room(it.chatId)
                    ?.isNew == true
            },
        )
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
        val address = home.chats.open(workspace.id, id).address
        waitForUpload(address)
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

    @Test
    fun aReplacementCannotTurnAnUploadingAnswerIntoAMessage() {
        open()
        play("question")
        waitFor(hasText("Send answer"))
        compose.mainClock.advanceTimeBy(600)
        val finish = upload()
        compose.runOnIdle { app.cloud.answerElsewhere(chat) }
        waitUntilGone(hasText("Send answer"))
        play("plan")
        waitFor(hasText("Reject"))
        compose.mainClock.advanceTimeBy(600)
        finish()
        checkDraft(chat.id)
        assertTrue(
            home
                .desk(workspace.id, chat.id)
                .sender.state.value.rows
                .isEmpty(),
        )
        assertTrue(texts.isEmpty())
        assertTrue(app.cloud.frames.none { it.text("type") == "AGENT_PERMISSION_RESPONSE" })
    }

    @Test
    fun anAnswerBehindAnOlderSaveReturnsWithItsFileAndLaterWords() = heldFile(ended = true)

    @Test
    fun anAnswerBehindAnOlderSaveReachesTheQuestionUnderTheMenu() = heldFile(ended = false)

    private fun heldFile(ended: Boolean) {
        open()
        play("question")
        waitFor(hasText("Send answer"))
        compose.mainClock.advanceTimeBy(600)
        val desk = home.desk(workspace.id, chat.id)
        val address = home.chats.open(workspace.id, chat.id).address
        val saving = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        compose.runOnIdle {
            app.drafts.submit(address, app.drafts[address]) {
                saving.complete(Unit)
                release.await()
                false
            }
        }
        app.waitUntil { saving.isCompleted }
        val finish = upload()
        finish()
        field.assertTextContains("")
        write("Later")
        app.closeKeyboard()
        press("More")
        waitFor(hasText("Close chat"))
        if (ended) {
            compose.runOnIdle { app.cloud.answerElsewhere(chat) }
            app.waitUntil {
                desk.state.value.asks.waiting
                    .isEmpty()
            }
        }
        compose.runOnIdle { release.complete(Unit) }
        tick()
        val answers = app.cloud.frames.filter { it.text("type") == "AGENT_QUESTION_RESPONSE" }
        assertTrue(
            texts.isEmpty() &&
                desk.sender.state.value.rows
                    .isEmpty(),
        )
        if (!ended) {
            val answer = answers.single().toString()
            assertTrue("Read this" in answer && "notes.md" in answer)
            assertEquals("Later", app.drafts[address].words.text)
            assertTrue(app.drafts[address].tiles.isEmpty())
            return
        }
        assertTrue(answers.isEmpty())
        val words = "Read this\nLater"
        checkDraft(chat.id, words)
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        waitFor(hasText(words) and hasSetTextAction())
        checkDraft(chat.id, words)
    }

    private fun waitForUpload(address: ChatAddress) {
        app.waitUntil {
            app.drafts[address]
                .tiles
                .singleOrNull()
                ?.state is TileState.Ready
        }
    }

    private fun checkDraft(
        id: String,
        words: String = "Read this",
    ) {
        assertTrue(checkDraftContents(id, words).state is TileState.Ready)
    }

    private fun checkDraftContents(
        id: String,
        words: String,
    ): Tile {
        val entry =
            app.drafts.all.value.entries
                .single { it.key.chatId == id }
        assertEquals(words, entry.value.words.text)
        val tile = entry.value.tiles.single()
        assertEquals("notes.md", (tile.content as TileContent.File).name)
        return tile
    }

    @Test
    fun stoppedUploadWithQuoteAndRetryKeepsEarlierMessagesPaused() {
        open()
        send("First")
        app.waitUntil { chat.state == LiveState.Working }
        send("Queued")
        waitFor(hasText("1 queued"))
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
        waitFor(hasText("1 queued"))
        val finish = upload()
        press("1 queued")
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
        waitForUpload(address)
        assertTrue(texts.isEmpty())
        checkDraft(chat.id)
    }

    @Test
    fun restartWhileWaitingRestoresTheFieldWithoutSending() {
        fun checkRestored(): Tile {
            val tile = checkDraftContents(chat.id, "Read this")
            assertTrue(texts.isEmpty())
            field.assertTextContains("Read this")
            return tile
        }

        open()
        val finish = upload()
        tick()
        app.resetPhone()
        waitFor(hasText(workspace.name))
        open()
        val address = home.chats.open(workspace.id, chat.id).address
        finish()
        checkRestored()
        waitForUpload(address)
        assertTrue(checkRestored().state is TileState.Ready)
    }
}
