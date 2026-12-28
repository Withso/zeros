package build.zeros.android.session.above

import android.content.Intent
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.text
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.session.workspace.pictureWithDialogs
import build.zeros.core.composer.AttachmentPolicy
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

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

    private fun share(big: Boolean) {
        val film =
            if (big) {
                other.largeFile(NAME, "video/mp4", 100_000_000L)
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
        write("Match this layout, and keep our colours")
        app.keyboard = 281.dp
    }

    private val writes get() =
        app.cloud.frames
            .filter {
                it.text("op") == "attachment.write"
            }.map { it.getValue("params").jsonObject }
    private val JsonObject.offset get() = get("offset")?.jsonPrimitive?.long

    @Test
    fun aLargeFileResumesAfterTheProcessIsGone() {
        val answer = app.cloud.answers.getValue("WORKSPACE_REQUEST")
        var through = 0L
        app.cloud.answers["WORKSPACE_REQUEST"] = { frame ->
            if (frame.text("op") != "attachment.write" ||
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
        app.resetPhone()
        waitFor(hasText(workspace.name))
        through = chunk
        open()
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
        assertEquals("Match this layout, and keep our colours", prompts.single().shown)
    }

    private companion object {
        const val NAME = "film-of-home.mp4"
    }
}
