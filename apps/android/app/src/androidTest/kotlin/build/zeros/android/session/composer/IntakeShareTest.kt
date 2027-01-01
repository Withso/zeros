package build.zeros.android.session.composer

import android.app.Activity
import android.app.Instrumentation
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ShortcutManager
import android.graphics.Color
import android.graphics.drawable.AdaptiveIconDrawable
import android.net.Uri
import android.os.Build
import androidx.core.graphics.drawable.toBitmap
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.android.MainActivity
import build.zeros.android.Screenshots
import build.zeros.composer.intake.ShareTarget
import build.zeros.composer.intake.ShareTargets
import build.zeros.composer.intake.Source
import build.zeros.composer.intake.shared
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.xmlpull.v1.XmlPullParser
import build.zeros.composer.R as ComposerR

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

    private fun takes(
        action: String,
        kind: String,
    ): Boolean {
        val intent = Intent(action).setType(kind).setPackage(context.packageName)
        return packages.queryIntentActivities(intent, 0).any { it.activityInfo.name == door.className }
    }

    @Test
    fun theShareWindowOffersTheAppForEverything() {
        for (kind in listOf("image/png", "video/mp4", "application/pdf", "text/plain")) {
            assertTrue(kind, takes(Intent.ACTION_SEND, kind))
            assertTrue(kind, takes(Intent.ACTION_SEND_MULTIPLE, kind))
        }
    }

    @Test
    fun aPictureSharedWithAChatGoesToTheScreenOfTheApp() {
        val started = mutableListOf<Intent>()
        shareOne { started += it }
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
    fun aFileThatTheOtherAppMayNotReadItselfEndsQuietly() {
        var asked = 0
        shareOne {
            asked++
            throw SecurityException("As Android does")
        }
        assertEquals(1, asked)
    }

    /** [onStart] stands for Android, when the screen of the app is asked for. */
    private fun shareOne(onStart: (Intent) -> Unit) {
        val monitor =
            object : Instrumentation.ActivityMonitor() {
                override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                    if (intent.component?.className != MainActivity::class.java.name) return null
                    onStart(intent)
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
    }

    @Test
    fun severalKeepTheirOrder() {
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).putExtra(Intent.EXTRA_STREAM, arrayListOf(two, one))
        val shared = shared(intent)
        assertEquals(listOf(Source(two), Source(one)), shared?.received?.files)
        assertNull("the person has yet to choose a chat", shared?.chat)
    }

    @Test
    fun oneThatIsMissingDoesntTakeTheOthersWithIt() {
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).putExtra(Intent.EXTRA_STREAM, arrayListOf(null, one))
        assertEquals(listOf(Source(one)), shared(intent)?.received?.files)
        val foreign = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, 7)
        assertNull("something else than an address", shared(foreign))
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

    @Test
    fun theLauncherOffersANewSessionThenThreeWorkspaceTargets() {
        val targets = ShareTargets(context)
        targets.show(emptyList(), canCreate = true)
        assertEquals(listOf("New session"), shown())
        targets.show(List(5) { ShareTarget("$it", "Workspace $it") }, canCreate = true)
        val rows = shortcuts.dynamicShortcuts.sortedBy { it.rank }
        val ids = listOf(ShareTargets.NEW_SESSION, "0", "1", "2").take(shortcuts.maxShortcutCountPerActivity)
        assertEquals(ids, rows.map { it.id })
        assertEquals(ids, rows.map { it.intent?.getStringExtra(Intent.EXTRA_SHORTCUT_ID) })
        assertEquals(ids.indices.toList(), rows.map { it.rank })
        assertTrue(rows.first().categories.isNullOrEmpty())
        assertTrue(rows.drop(1).all { it.categories == setOf("build.zeros.composer.CHAT") })
        targets.show(emptyList())
        assertTrue(shown().isEmpty())
    }

    @Test
    fun newSessionHasAVisiblePlusOnTheSameGroundAsAWorkspace() {
        val plus = checkNotNull(context.getDrawable(ComposerR.drawable.ic_composer_new_session))
        val workspace = checkNotNull(context.getDrawable(ComposerR.drawable.ic_composer_share))
        assertTrue(plus is AdaptiveIconDrawable)
        val picture = plus.toBitmap(216, 216)
        val ground = workspace.toBitmap(216, 216).getPixel(108, 108)
        assertEquals(ground, picture.getPixel(80, 80))
        assertEquals(Color.WHITE, picture.getPixel(108, 108))
        Screenshots.save(picture, "new-072-icon")
    }

    @Test
    fun aPinnedNewSessionStillOpensANewSessionAfterSigningInAgain() {
        assumeTrue(Build.FINGERPRINT == "robolectric")
        val targets = ShareTargets(context)
        targets.show(emptyList(), canCreate = true)
        assertTrue(shortcuts.requestPinShortcut(shortcuts.dynamicShortcuts.single(), null))
        targets.show(emptyList())
        targets.show(emptyList(), canCreate = true)
        val pin = shortcuts.pinnedShortcuts.single()
        assertEquals("New session", pin.shortLabel)
        assertEquals(ShareTargets.NEW_SESSION, pin.intent?.getStringExtra(Intent.EXTRA_SHORTCUT_ID))
        targets.show(emptyList())
    }

    @Test
    fun theNewestStandFirstAndTheRestIsLeftOut() {
        val targets = ShareTargets(context)
        targets.show(List(20) { ShareTarget("$it", "Chat $it") })
        val most = minOf(8, shortcuts.maxShortcutCountPerActivity)
        assertEquals(List(most) { "Chat $it" }, shown())
        targets.sent("1")
        targets.show(listOf(ShareTarget("1", "Chat 1"), ShareTarget("0", "Renamed")))
        assertEquals(listOf("Chat 1", "Renamed"), shown())
        targets.show(emptyList())
        assertEquals(emptyList<String>(), shown())
    }

    /** An emulator would ask the person first. */
    @Test
    fun aPinnedChatLosesItsNameWithTheSignOut() {
        assumeTrue(Build.FINGERPRINT == "robolectric")
        val targets = ShareTargets(context)
        val chats = listOf(ShareTarget("1", "Working rows"), ShareTarget("2", "Release note"))
        targets.show(chats)
        shortcuts.requestPinShortcut(shortcuts.dynamicShortcuts.first { it.id == "1" }, null)
        targets.show(chats.takeLast(1))
        assertEquals("another chat only pushed it out", "Working rows", shortcuts.pinnedShortcuts.single().shortLabel)
        targets.show(emptyList())
        assertTrue(shortcuts.pinnedShortcuts.none { it.shortLabel == "Working rows" })
        targets.show(chats)
        assertEquals("the next sign-in", "Working rows", shortcuts.pinnedShortcuts.single().shortLabel)
    }

    @Test
    fun aTapOnAChatReachesAnAppThatRuns() {
        ShareTargets(context).show(listOf(ShareTarget("1", "Working rows")))
        val open = checkNotNull(shortcuts.dynamicShortcuts.single().intent)
        assertEquals("1", open.getStringExtra(Intent.EXTRA_SHORTCUT_ID))
        val flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        assertEquals(flags, open.flags and flags)
    }

    /** Android looks for the chats of the app only by what this file says. */
    @Test
    fun theShareWindowFindsTheChats() {
        ShareTargets(context).show(listOf(ShareTarget("1", "Working rows")))
        val names = mutableMapOf<String, String>()
        context.resources.getXml(ComposerR.xml.composer_share_targets).use { file ->
            while (file.next() != XmlPullParser.END_DOCUMENT) {
                if (file.eventType != XmlPullParser.START_TAG) continue
                for (index in 0 until file.attributeCount) names[file.name] = file.getAttributeValue(index)
            }
        }
        assertEquals(door.className, names["share-target"])
        assertEquals("*/*", names["data"])
        assertEquals(shortcuts.dynamicShortcuts.single().categories, setOf(names["category"]))
        val icon = checkNotNull(context.getDrawable(ComposerR.drawable.ic_composer_share))
        assertTrue("without a white ground", icon is AdaptiveIconDrawable)
        Screenshots.save(icon.toBitmap(216, 216), "composer-031-chat")
    }

    private fun shown() = shortcuts.dynamicShortcuts.sortedBy { it.rank }.map { it.shortLabel }
}
