package build.zeros.android.session.composer

import android.app.Activity
import android.app.Instrumentation
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutManager
import android.net.Uri
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.MainActivity
import build.zeros.composer.intake.ShareTarget
import build.zeros.composer.intake.ShareTargets
import build.zeros.composer.intake.Source
import build.zeros.composer.intake.shared
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** From the share window of another app to a chat: frames 31 to 33. */
@RunWith(AndroidJUnit4::class)
class IntakeShareTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val packages = context.packageManager
    private val door = ComponentName(context, "build.zeros.composer.intake.ShareActivity")
    private val shortcuts = context.getSystemService(ShortcutManager::class.java)
    private val one = Uri.parse("content://photos/1")
    private val two = Uri.parse("content://photos/2")

    @After
    fun clean() {
        packages.setComponentEnabledSetting(
            door,
            PackageManager.COMPONENT_ENABLED_STATE_DEFAULT,
            PackageManager.DONT_KILL_APP,
        )
    }

    private fun takes(
        action: String,
        kind: String,
        flags: Int = 0,
    ): Boolean {
        val intent = Intent(action).setType(kind).setPackage(context.packageName)
        return packages.queryIntentActivities(intent, flags).any { it.activityInfo.name == door.className }
    }

    @Test
    fun theAppIsntInTheShareWindowYet() {
        assertFalse(packages.getActivityInfo(door, PackageManager.MATCH_DISABLED_COMPONENTS).enabled)
        assertFalse(takes(Intent.ACTION_SEND, "image/png"))
    }

    @Test
    fun onceItIsItTakesEverything() {
        for (kind in listOf("image/png", "video/mp4", "application/pdf", "text/plain")) {
            assertTrue(kind, takes(Intent.ACTION_SEND, kind, PackageManager.MATCH_DISABLED_COMPONENTS))
            assertTrue(kind, takes(Intent.ACTION_SEND_MULTIPLE, kind, PackageManager.MATCH_DISABLED_COMPONENTS))
        }
    }

    @Test
    fun aPictureSharedWithAChatGoesToTheScreenOfTheApp() {
        packages.setComponentEnabledSetting(
            door,
            PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
            PackageManager.DONT_KILL_APP,
        )
        val started = mutableListOf<Intent>()
        val monitor =
            object : Instrumentation.ActivityMonitor() {
                override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                    if (intent.component?.className != MainActivity::class.java.name) return null
                    started += intent
                    return Instrumentation.ActivityResult(Activity.RESULT_OK, null)
                }
            }
        instrumentation.addMonitor(monitor)
        try {
            val share =
                Intent(Intent.ACTION_SEND)
                    .setComponent(door)
                    .setType("image/png")
                    .putExtra(Intent.EXTRA_STREAM, one)
                    .putExtra(Intent.EXTRA_TEXT, "Look")
                    .putExtra(Intent.EXTRA_SHORTCUT_ID, "chat-1")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ActivityScenario.launch<Activity>(share).close()
        } finally {
            instrumentation.removeMonitor(monitor)
        }
        val intent = started.single()
        val shared = shared(intent)
        assertNotNull(shared)
        assertEquals("chat-1", shared!!.chat)
        assertEquals(listOf(Source(one)), shared.received.files)
        assertEquals("Look", shared.received.text)
        assertTrue(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
        assertEquals("the right to read goes along", one, intent.clipData?.getItemAt(0)?.uri)
    }

    @Test
    fun severalKeepTheirOrder() {
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).putExtra(Intent.EXTRA_STREAM, arrayListOf(two, one))
        val shared = shared(intent)
        assertEquals(listOf(Source(two), Source(one)), shared?.received?.files)
        assertNull("the person has yet to choose a chat", shared?.chat)
    }

    @Test
    fun aLinkIsText() {
        val shared = shared(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "https://zeros.build"))
        assertEquals("https://zeros.build", shared?.received?.text)
        assertEquals(emptyList<Source>(), shared?.received?.files)
    }

    @Test
    fun whatSharesNothingIsNothing() {
        assertNull(shared(Intent(Intent.ACTION_MAIN)))
        assertNull(shared(Intent(Intent.ACTION_SEND)))
        val path = Uri.parse("file://${context.filesDir}/drafts")
        assertNull("no app names a path", shared(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, path)))
    }

    @Test
    fun theLastChatsStandInTheShareWindow() {
        val targets = ShareTargets(context, android.R.drawable.sym_def_app_icon)
        targets.show(listOf(ShareTarget("1", "Working rows"), ShareTarget("2", "Release note")))
        assertEquals(listOf("Working rows", "Release note"), shown())
        targets.show(listOf(ShareTarget("2", "Release note"), ShareTarget("3", "")))
        assertEquals(listOf("Release note", context.applicationInfo.loadLabel(packages)), shown())
        val first = shortcuts.dynamicShortcuts.first { it.id == "2" }
        assertEquals(setOf("build.zeros.composer.CHAT"), first.categories)
        targets.show(emptyList())
        assertEquals(emptyList<String>(), shown())
    }

    private fun shown() = shortcuts.dynamicShortcuts.sortedBy { it.rank }.map { it.shortLabel }
}
