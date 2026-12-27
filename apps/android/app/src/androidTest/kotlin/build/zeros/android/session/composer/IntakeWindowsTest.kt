package build.zeros.android.session.composer

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.core.app.ActivityOptionsCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.composer.intake.Intake
import build.zeros.composer.intake.IntakeWindows
import build.zeros.composer.intake.Source
import build.zeros.composer.intake.rememberIntakeWindows
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The windows of Android behind the +: frames 16, 18 and 19. */
@RunWith(AndroidJUnit4::class)
class IntakeWindowsTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val picked = mutableListOf<List<Source>>()
    private lateinit var windows: IntakeWindows
    private lateinit var asked: Intent

    /** What the other app gives back. Null if the phone has no such app. */
    private var answer: ((Intent) -> Intent?)? = { null }

    private val phone =
        object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(
                requestCode: Int,
                contract: ActivityResultContract<I, O>,
                input: I,
                options: ActivityOptionsCompat?,
            ) {
                asked = contract.createIntent(rule.activity, input)
                val app = answer ?: throw ActivityNotFoundException()
                val result = app(asked)
                dispatchResult(
                    requestCode,
                    if (result ==
                        null
                    ) {
                        Activity.RESULT_CANCELED
                    } else {
                        Activity.RESULT_OK
                    },
                    result,
                )
            }
        }

    @Before
    fun show() {
        val owner =
            object : ActivityResultRegistryOwner {
                override val activityResultRegistry = phone
            }
        rule.setContent {
            CompositionLocalProvider(LocalActivityResultRegistryOwner provides owner) {
                windows = rememberIntakeWindows(picked::add)
            }
        }
    }

    private fun open(window: IntakeWindows.() -> Boolean): Boolean = rule.runOnUiThread<Boolean> { windows.window() }

    private fun give(vararg uris: String) =
        Intent().apply {
            clipData = ClipData.newRawUri(null, Uri.parse(uris[0]))
            uris.drop(1).forEach { clipData?.addItem(ClipData.Item(Uri.parse(it))) }
        }

    private val waiting get() =
        rule.activity.cacheDir
            .resolve("camera")
            .list()
            .orEmpty()
            .toList()

    @Test
    fun theCameraWritesIntoOneFileThatGoesOnceItIsCopied() {
        answer = { intent ->
            val uri = intent.clipData!!.getItemAt(0).uri
            rule.activity.contentResolver
                .openOutputStream(uri)!!
                .use { it.write("picture".encodeToByteArray()) }
            Intent()
        }
        assertTrue(open { camera() })
        assertEquals(MediaStore.ACTION_IMAGE_CAPTURE, asked.action)
        assertTrue(asked.flags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION != 0)
        assertEquals(1, waiting.size)

        val folder = rule.activity.cacheDir.resolve("intake-windows-test")
        val intake = Intake(rule.activity, folder, TestRules)
        val tile = runBlocking { intake.bring(intake.look(picked.single()).single()) }
        assertEquals(TileState.Waiting, tile.state)
        assertEquals("Photo.jpg", (tile.content as TileContent.File).name)
        assertEquals(emptyList<String>(), waiting)
        folder.deleteRecursively()
    }

    @Test
    fun noPhotoTakenIsNothing() {
        assertTrue(open { camera() })
        assertTrue(picked.isEmpty())
        assertEquals(emptyList<String>(), waiting)
    }

    @Test
    fun filesComeAsTheyAreAndInOrder() {
        answer = { give("content://files/b", "content://files/a") }
        assertTrue(open { files() })
        assertTrue(Intent.CATEGORY_OPENABLE in asked.categories)
        assertTrue(asked.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
        val names = picked.single().map { it.uri.lastPathSegment }
        assertEquals(listOf("b", "a"), names)
        assertTrue(picked.single().all { it.isExact })
    }

    @Test
    fun photosComeInTheOrderOfTheTaps() {
        answer = { give("content://media/2", "content://media/1") }
        assertTrue(open { photos() })
        assertEquals(listOf("2", "1"), picked.single().map { it.uri.lastPathSegment })
        assertFalse(picked.single().any { it.isExact })
    }

    @Test
    fun aPhoneWithoutSuchAnAppSaysSo() {
        answer = null
        assertFalse(open { files() })
        assertFalse(open { camera() })
        assertTrue(picked.isEmpty())
    }
}
