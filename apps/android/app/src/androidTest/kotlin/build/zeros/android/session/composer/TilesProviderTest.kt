package build.zeros.android.session.composer

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.composer.intake.Intake
import build.zeros.core.composer.TileContent
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileNotFoundException

/** A tile that is tapped opens in another app, which gets this one file and nothing else. */
@RunWith(AndroidJUnit4::class)
class TilesProviderTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val resolver = context.contentResolver
    private val folder = context.noBackupFilesDir.resolve("accounts/tiles-test/files")
    private val intake by lazy { Intake(context, folder, TestRules) }
    private val file = folder.resolve("one/Read me first.txt")

    @Before
    fun write() {
        file.parentFile?.mkdirs()
        file.writeText("the words")
    }

    @After
    fun clean() {
        folder.parentFile?.deleteRecursively()
    }

    /** What the other app was started with. */
    private fun opened(place: String): Intent? {
        var asked: Intent? = null
        val monitor =
            object : Instrumentation.ActivityMonitor() {
                override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                    if (intent.action != Intent.ACTION_VIEW) return null
                    asked = intent
                    return Instrumentation.ActivityResult(Activity.RESULT_OK, null)
                }
            }
        val content = TileContent.File("Read me first.txt", "text/plain", 9, place)
        ActivityScenario.launch(ComponentActivity::class.java).use {
            instrumentation.addMonitor(monitor)
            var hasOpened = false
            instrumentation.runOnMainSync { hasOpened = intake.open(content) }
            instrumentation.removeMonitor(monitor)
            assertEquals(asked != null, hasOpened)
        }
        return asked
    }

    @Test
    fun theOtherAppReadsTheFile() {
        val intent = checkNotNull(opened(file.path))
        val uri = checkNotNull(intent.data)
        assertEquals("text/plain", intent.type)
        assertTrue(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
        assertEquals(0, intent.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        assertEquals("the words", resolver.openInputStream(uri)?.use { it.readBytes().decodeToString() })
        assertEquals("text/plain", resolver.getType(uri))
        resolver.query(uri, null, null, null, null)!!.use { row ->
            assertTrue(row.moveToFirst())
            assertEquals("Read me first.txt", row.getString(row.getColumnIndexOrThrow(OpenableColumns.DISPLAY_NAME)))
            assertEquals(9L, row.getLong(row.getColumnIndexOrThrow(OpenableColumns.SIZE)))
        }
        assertThrows(FileNotFoundException::class.java) { resolver.openOutputStream(uri, "w") }
    }

    @Test
    fun nothingElseIsLent() {
        assertFalse("it is gone", opened(folder.resolve("two/none.txt").path) != null)
        val other = File(context.filesDir, "secret.txt").apply { writeText("secret") }
        assertFalse(opened(other.path) != null)
        val root = Uri.parse("content://${context.packageName}.tiles")
        val outside =
            listOf(
                root
                    .buildUpon()
                    .appendPath("..")
                    .appendPath("..")
                    .appendPath("files")
                    .appendPath("secret.txt")
                    .build(),
                root.buildUpon().appendPath(listOf("..", "..", "files", "secret.txt").joinToString("/")).build(),
                root,
            )
        for (uri in outside) assertThrows(FileNotFoundException::class.java) { resolver.openInputStream(uri) }
        other.delete()
    }
}
