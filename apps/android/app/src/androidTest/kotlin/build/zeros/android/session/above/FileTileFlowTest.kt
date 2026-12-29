package build.zeros.android.session.above

import android.content.Intent
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleAccount
import build.zeros.android.pressBack
import build.zeros.android.session.composer.OtherApp
import build.zeros.android.session.workspace.pictureWithDialogs
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class FileTileFlowTest : AboveFlow() {
    private val other =
        OtherApp(
            InstrumentationRegistry
                .getInstrumentation()
                .targetContext.cacheDir
                .resolve("file-tiles"),
        )

    init {
        app.resolver = other.resolver
    }

    @Test
    fun readCodeBeforeAndAfterSending() {
        val code = "let duration = 95"
        val files =
            listOf(
                other.offer(ByteArray(120), "brand-guide.pdf", "application/pdf"),
                other.offer(ByteArray(212_000) { 65 }, "measurements.csv", "text/csv"),
                other.offer(code.encodeToByteArray(), "PuzzleGlyph.swift", "text/plain"),
                other.offer(ByteArray(150), "interview.m4a", "audio/mp4"),
                other.offer(ByteArray(200), "film-of-home.mp4", "video/mp4"),
                other.offer(ByteArray(130), "notes.docx", "application/octet-stream"),
            )
        val share =
            Intent(Intent.ACTION_SEND_MULTIPLE)
                .setType("*/*")
                .putExtra(Intent.EXTRA_STREAM, ArrayList(files.map { it.uri }))
                .putExtra(Intent.EXTRA_SHORTCUT_ID, "cloud/${SampleAccount.ORGANIZATION}/${workspace.id}/${chat.id}")
        compose.runOnUiThread { app.share.take(share) }
        val tiles =
            hasScrollToIndexAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.HorizontalScrollAxisRange)
        waitFor(tiles)
        compose.waitForIdle()
        compose.onNode(tiles).performScrollToIndex(2)
        waitFor(hasText("PuzzleGlyph.swift"))
        write("read this code")
        compose.onNodeWithText("PuzzleGlyph.swift").performClick()
        waitFor(hasText(code, substring = true))
        compose.pressBack()
        waitFor(hasText("read this code"))
        press("Send")
        app.waitUntil { prompts.isNotEmpty() }
        waitFor(hasText("Send follow up"))
        waitFor(hasText("PuzzleGlyph.swift"))
        waitFor(hasText("notes.docx"))
        compose.onNodeWithText("212 KB", useUnmergedTree = true).assertExists()
        Screenshots.save(compose.pictureWithDialogs(), "composer-037-files")
        compose.onNodeWithText("PuzzleGlyph.swift").performClick()
        waitFor(hasText(code, substring = true))
    }
}
