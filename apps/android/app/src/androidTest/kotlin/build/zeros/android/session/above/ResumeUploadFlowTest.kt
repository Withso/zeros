package build.zeros.android.session.above

import android.app.AppComponentFactory
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.DeliveryWork
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.session.composer.grantUploadNotifications
import build.zeros.android.session.composer.runUploadJob
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.auth.AccountKey
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.home.AccountPlace
import build.zeros.core.send.needsDelivery
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class ResumeUploadFlowTest : AboveFlow() {
    private val other =
        OtherApp(
            InstrumentationRegistry
                .getInstrumentation()
                .targetContext.cacheDir
                .resolve("upload-files"),
        )
    private val chunk = AttachmentPolicy.CHUNK_BYTES.toLong()

    init {
        app.resolver = other.resolver
    }

    @Before
    fun allowUploadNotifications() = grantUploadNotifications()

    private fun share(
        big: Boolean,
        size: Long = 100_000_000L,
    ) {
        val film =
            if (big) {
                other.largeFile(NAME, "video/mp4", size)
            } else {
                other.offer(
                    ByteArray(3 * chunk.toInt()),
                    NAME,
                    "video/mp4",
                )
            }
        val share =
            Intent(Intent.ACTION_SEND)
                .setType("video/mp4")
                .putExtra(Intent.EXTRA_STREAM, film.uri)
                .putExtra(Intent.EXTRA_SHORTCUT_ID, "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}")
        compose.runOnUiThread { app.share.take(share) }
        waitFor(hasText(NAME))
        write(WORDS)
        app.keyboard = 281.dp
    }

    private val writes get() =
        app.cloud.frames
            .filter {
                it.text("op") == "attachment.write"
            }.map { it.getValue("params").jsonObject }
    private val JsonObject.offset get() = get("offset")?.jsonPrimitive?.long

    private fun sendLargeFile(): () -> Unit {
        val request = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var finish: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") == "attachment.write" && frame.getValue("params").jsonObject.offset == chunk) {
                finish = { request(frame) }
            } else {
                request(frame)
            }
        }
        open()
        share(big = true, size = SIZE)
        app.waitUntil { finish != null }
        press("Send")
        app.waitUntil {
            app.drafts.waitingUploads.current
                .singleOrNull()
                ?.chat
                ?.chatId == chat.id
        }
        compose.mainClock.advanceTimeBy(500)
        assertTrue(prompts.isEmpty())
        return {
            app.cloud.answers["WORKSPACE_REQUEST"] = request
            finish!!()
        }
    }

    private fun checkDelivery() {
        app.waitUntil { prompts.isNotEmpty() }
        val sent = prompts.single()
        val home = (app.home.place.value as AccountPlace.Inside).home
        val history = home.chats.open(workspace.id, chat.id)
        val sender = home.desk(workspace.id, chat.id).sender
        app.waitUntil {
            history.state.value.transcript
                ?.messages
                ?.count { it.id == sent.id } == 1 &&
                sender.state.value.rows
                    .isEmpty()
        }
        compose.mainClock.advanceTimeBy(30_000)
        compose.waitForIdle()
        assertEquals(chat.id, sent.chat.id)
        assertEquals(WORDS, sent.shown)
        val attachment = checkNotNull(sent.attachments).jsonArray.single().jsonObject
        assertEquals(NAME, attachment.text("name"))
        assertEquals(SIZE, attachment.getValue("size").jsonPrimitive.long)
        assertEquals(1, prompts.size)
        assertEquals(1, app.cloud.requests.count { it.method == "POST" && it.path.endsWith("/prompts") })
        assertTrue(app.drafts[history.address].isEmpty)
        assertTrue(
            sender.state.value.rows
                .isEmpty(),
        )
        assertTrue(
            app.drafts.waitingUploads.current
                .isEmpty(),
        )
        compose.onNodeWithText(sent.shown).assertIsDisplayed()
        compose.onNodeWithText(NAME).assertIsDisplayed()
    }

    @Test
    fun theSentFileStillWaitsWhenTheActivityReturns() {
        val finish = sendLargeFile()
        val scenario = compose.activityRule.scenario
        scenario.moveToState(Lifecycle.State.CREATED)
        compose.mainClock.advanceTimeBy(30_000)
        scenario.moveToState(Lifecycle.State.RESUMED)
        waitFor(hasText(NAME))
        waitFor(hasText(WORDS))
        assertEquals(
            chat.id,
            app.drafts.waitingUploads.current
                .single()
                .chat.chatId,
        )
        compose.runOnIdle { finish() }
        checkDelivery()
    }

    @Test
    fun theSentFileSurvivesRecreatingTheActivityDuringUpload() {
        val finish = sendLargeFile()
        compose.activityRule.scenario.recreate()
        // The test activity starts at Home, with the same account.
        app.start()
        open()
        waitFor(hasText(NAME))
        assertEquals(
            chat.id,
            app.drafts.waitingUploads.current
                .single()
                .chat.chatId,
        )
        compose.runOnIdle { finish() }
        checkDelivery()
    }

    @Test
    fun theUploadAndMessageFinishWhileTheActivityIsStopped() {
        val finish = sendLargeFile()
        val scenario = compose.activityRule.scenario
        scenario.moveToState(Lifecycle.State.CREATED)
        compose.runOnUiThread { finish() }
        app.waitUntil { prompts.isNotEmpty() }
        compose.mainClock.advanceTimeBy(30_000)
        assertEquals(Lifecycle.State.CREATED, scenario.state)
        scenario.moveToState(Lifecycle.State.RESUMED)
        checkDelivery()
    }

    @Test
    fun theWorkerFinishesTheSentFileAfterConnectionReturnsOffScreen() {
        var scheduled = 0
        val work = DeliveryWork(app.sends) { scheduled++ }
        app.queue = work
        app.resetPhone()
        waitFor(hasText(workspace.name))
        val finish = sendLargeFile()
        val scenario = compose.activityRule.scenario
        scenario.moveToState(Lifecycle.State.CREATED)
        compose.runOnUiThread { app.cloud.isOnline = false }
        app.waitUntil { scheduled > 0 }
        compose.runOnUiThread { finish() }
        val account = AccountKey("alpha", SampleAccount.ID)
        assertTrue(runBlocking { work.needsDelivery(account, SampleAccount.ORGANIZATION) })
        val delivery =
            CoroutineScope(Dispatchers.IO).async {
                val updates = launch { app.home.stayLive() }
                try {
                    work.drainAll(account, app.home, app.fields)
                } finally {
                    updates.cancel()
                }
            }
        compose.runOnUiThread { app.cloud.isOnline = true }
        app.waitUntil { delivery.isCompleted }
        assertTrue(runBlocking { delivery.await() })
        assertTrue(!runBlocking { work.needsDelivery(account, SampleAccount.ORGANIZATION) })
        assertEquals(1, prompts.size)
        assertEquals(Lifecycle.State.CREATED, scenario.state)
        scenario.moveToState(Lifecycle.State.RESUMED)
        checkDelivery()
    }

    @Test
    fun aLargeFileResumesAfterTheProcessIsGone() {
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var through = 0L
        var holdProbe = false
        var releaseProbe: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (holdProbe && frame.text("op") == "attachment.write") {
                releaseProbe = { answer(frame) }
            } else if (frame.text("op") != "attachment.write" ||
                (frame.getValue("params").jsonObject.offset ?: 0) <= through
            ) {
                answer(frame)
            }
        }
        open()
        share(big = true)
        app.waitUntil { writes.any { it.offset == chunk } }
        assertTrue(writes.first()["resume"]?.jsonObject?.text("sha256") != null)
        waitFor(hasText("1 of 100 MB"))
        compose.mainClock.advanceTimeBy(500)
        Screenshots.save(compose.pictureWithDialogs(), "composer-040")
        val previous = writes.size
        holdProbe = true
        app.resetPhone()
        app.waitUntil {
            compose.onAllNodes(hasText(workspace.name)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        through = chunk
        open()
        app.waitUntil { releaseProbe != null }
        compose.onNodeWithText("0 of 100 MB").assertDoesNotExist()
        compose.runOnIdle {
            holdProbe = false
            releaseProbe!!()
        }
        waitFor(hasText("2 of 100 MB"))
        assertEquals(writes.first().text("uploadId"), writes[previous].text("uploadId"))
        assertEquals(chunk, writes.drop(previous).firstNotNullOf { it.offset })
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun aTapAfterThreeRetriesContinuesFromTheCheckedPlace() {
        val write = app.cloud.operations.getValue("attachment.write")
        var failures = 0
        app.cloud.operations["attachment.write"] = { space, params ->
            if (params.offset == chunk) {
                failures++
                throw SampleRefusal(503, "BUSY")
            }
            write(space, params)
        }
        open()
        share(big = false)
        app.waitUntil { failures > 0 }
        assertTrue(writes.first()["resume"]?.jsonObject?.text("sha256") != null)
        for ((attempt, pause) in listOf(1, 4, 16, 1).withIndex()) {
            app.waitUntil { failures > attempt }
            compose.mainClock.advanceTimeBy(pause * 1000L + 100)
        }
        waitFor(hasText("Couldn’t upload"))
        assertEquals(4, failures)
        Screenshots.save(compose.pictureWithDialogs(), "composer-046")
        val previous = writes.size
        app.cloud.operations["attachment.write"] = write
        compose.onNodeWithText(NAME).performClick()
        app.waitUntil { writes.any { it.offset == 2 * chunk } }
        assertEquals(chunk, writes.drop(previous).firstNotNullOf { it.offset })
        assertTrue(prompts.isEmpty())
        press("Send")
        app.waitUntil { prompts.size == 1 }
        assertEquals(WORDS, prompts.single().shown)
    }

    private fun copyOnPhone(): File {
        val film =
            app.drafts.all.value.values
                .flatMap { it.tiles }
                .single()
                .content as TileContent.File
        return File(film.place)
    }

    @Test
    fun aChangedCopyCannotLeaveOnlyTheWordsAtSend() {
        interruptSend { it.appendBytes(byteArrayOf(1)) }
    }

    @Test
    fun aMissingCopyCannotLeaveOnlyTheWordsAtSend() {
        interruptSend { assertTrue(it.delete()) }
    }

    private fun interruptSend(change: (File) -> Unit) {
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var release: (() -> Unit)? = null
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") == "attachment.write" && frame.getValue("params").jsonObject.offset == chunk) {
                release = { answer(frame) }
            } else {
                answer(frame)
            }
        }
        open()
        share(big = false)
        app.waitUntil { release != null }
        press("Send")
        change(copyOnPhone())
        val write = app.cloud.operations.getValue("attachment.write")
        compose.runOnIdle {
            app.cloud.operations["attachment.write"] = { _, _ -> throw SampleRefusal(503, "BUSY") }
            release!!()
            app.cloud.operations["attachment.write"] = write
        }
        compose.mainClock.advanceTimeBy(2000)
        waitFor(hasText("Couldn’t upload"))
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun losingTheFinalReceiptDoesNotTrustAnEqualLengthCopy() {
        val write = app.cloud.operations.getValue("attachment.write")
        var lost = false
        app.cloud.operations["attachment.write"] = { space, params ->
            val reply = write(space, params)
            if (params.offset == 2 * chunk) {
                lost = true
                throw SampleRefusal(503, "BUSY")
            }
            reply
        }
        open()
        share(big = false)
        app.waitUntil { lost }
        val previous = writes.size
        val file = copyOnPhone()
        file.writeBytes(ByteArray(file.length().toInt()) { 22 })
        app.cloud.operations["attachment.write"] = write
        app.resetPhone()
        app.waitUntil {
            compose.onAllNodes(hasText(workspace.name)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        open()
        app.waitUntil {
            app.drafts.all.value.values
                .flatMap { it.tiles }
                .singleOrNull()
                ?.state is TileState.Ready
        }
        val resumed = writes.drop(previous).filter { it.offset != null }
        assertEquals(listOf(0L, chunk, 2 * chunk), resumed.map { it.offset })
        assertTrue(resumed.first().text("attachmentId") != writes.first().text("attachmentId"))
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun aSmallUploadReconnectsWhileAnotherWorkspaceIsOpen() {
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") != "attachment.write" || frame.getValue("params").jsonObject.offset != chunk) {
                answer(frame)
            }
        }
        open()
        share(big = false)
        app.waitUntil { writes.any { it.offset == chunk } }
        app.closeKeyboard()
        press("Back")
        val otherWorkspace = app.cloud.asleep
        compose.runOnIdle { app.cloud.wake(otherWorkspace) }
        waitFor(hasText(otherWorkspace.name))
        open(otherWorkspace)
        app.waitUntil { app.cloud.isConnected(otherWorkspace) }
        compose.mainClock.advanceTimeBy(8000)
        val previous = writes.size
        compose.runOnIdle {
            app.cloud.answers["WORKSPACE_REQUEST"] = answer
            app.cloud.interrupt(workspace, 1013, "relay_restarting")
            app.cloud.restoreLinks()
        }
        app.waitUntil { writes.drop(previous).any { it.offset == 2 * chunk } }
        assertEquals(chunk, writes.drop(previous).firstNotNullOf { it.offset })
        assertTrue(app.cloud.requests.none { it.route.endsWith("/start") })
        assertTrue(prompts.isEmpty())
    }

    @Test
    fun cancellingTheTwoFileNotificationStopsBothUploads() {
        val activity = compose.activity
        val device = Build.FINGERPRINT != "robolectric"
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") != "attachment.write" || frame.getValue("params").jsonObject.offset != chunk) {
                answer(frame)
            }
        }
        open()
        val files =
            arrayListOf(
                other.largeFile(NAME, "video/mp4", 100_000_000L).uri,
                other.largeFile("more.mp4", "video/mp4", 200_000_000L).uri,
            )
        val share =
            Intent(Intent.ACTION_SEND_MULTIPLE)
                .setType("video/mp4")
                .putExtra(Intent.EXTRA_STREAM, files)
                .putExtra(Intent.EXTRA_SHORTCUT_ID, "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}")
        compose.runOnUiThread { app.share.take(share) }
        app.waitUntil { writes.count { it.offset == chunk } == 2 }
        if (device) {
            runUploadJob(activity.packageName)
            val manager = activity.getSystemService(NotificationManager::class.java)

            fun notice() =
                manager.activeNotifications.map { it.notification }.firstOrNull {
                    it.extras.getString(Notification.EXTRA_TITLE) == "Uploading 2 files"
                }
            app.waitUntil { notice() != null }
            notice()!!
                .actions
                .single()
                .actionIntent
                .send()
        } else {
            compose.runOnIdle {
                val intent = Intent()
                // Robolectric does not start the notification service. Deliver Cancel to its manifest receiver.
                AppComponentFactory()
                    .instantiateReceiver(activity.classLoader, "build.zeros.composer.intake.CancelUpload", intent)
                    .onReceive(activity, intent)
            }
        }
        app.waitUntil {
            app.drafts.all.value.values
                .flatMap { it.tiles }
                .count { it.state == TileState.Failed } == 2
        }
        assertTrue(prompts.isEmpty())
    }

    private companion object {
        const val WORDS = "Match this layout, and keep our colours"
        const val SIZE = 60_000_000L
        const val NAME = "film-of-home.mp4"
    }
}
