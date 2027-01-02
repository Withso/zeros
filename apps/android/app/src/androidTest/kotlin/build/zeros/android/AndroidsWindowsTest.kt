package build.zeros.android

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutManager
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.provider.MediaStore
import android.view.WindowInsets
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import build.zeros.android.session.composer.ComposerSamples
import build.zeros.composer.intake.BackgroundUpload
import build.zeros.composer.intake.BigUpload
import build.zeros.composer.intake.hasPhotoPanel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.InputStream

/**
 * Composer 12, 16 to 20, 24, 27, 29, 31, 40, 64 and 75: the message field between the windows of a whole Android, with its
 * camera, its files and its photos.
 */
@RunWith(AndroidJUnit4::class)
class AndroidsWindowsTest {
    @get:Rule(order = 0)
    val screenKeyboard = ScreenKeyboard()

    @get:Rule(order = 1)
    val over = StartOver()

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val phone by lazy { WholePhone() }
    private val samples by lazy { ComposerSamples(context) }
    private val ours = mutableListOf<Uri>()

    @Before
    fun open() {
        assumeTrue("needs the whole Android", Build.FINGERPRINT != "robolectric")
        context.startActivity(Intent(context, SampleActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        phone.tapToLeave("Filter workspaces", ".*$WORKSPACE.*")
        phone.waitFor(HINT)
    }

    @After
    fun leave() {
        ours.forEach { context.contentResolver.delete(it, null, null) }
        activities().forEach { activity -> instrumentation.runOnMainSync(activity::finishAndRemoveTask) }
        if (Build.FINGERPRINT != "robolectric") phone.press("KEYCODE_HOME")
    }

    private fun activities(): List<Activity> {
        val all = mutableListOf<Activity>()
        instrumentation.runOnMainSync {
            val monitor = ActivityLifecycleMonitorRegistry.getInstance()
            Stage.entries.filter { it != Stage.DESTROYED }.forEach { all += monitor.getActivitiesInStage(it) }
        }
        return all.filterIsInstance<SampleActivity>()
    }

    private val clipboard get() = context.getSystemService(ClipboardManager::class.java)

    /** As if another app had put it there. */
    private fun keep(
        name: String,
        type: String,
        folder: Uri,
        content: InputStream,
    ): Uri {
        val values =
            ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, type)
            }
        val uri = checkNotNull(context.contentResolver.insert(folder, values))
        ours += uri
        checkNotNull(context.contentResolver.openOutputStream(uri)).use(content::copyTo)
        return uri
    }

    private fun keepPicture(
        name: String,
        path: String,
    ): Uri = keep(name, "image/png", MediaStore.Images.Media.EXTERNAL_CONTENT_URI, File(path).inputStream())

    private fun keepText(
        name: String,
        type: String,
    ): Uri = keep(name, type, DOWNLOADS, "Working rows\n".byteInputStream())

    /** With its keyboard, because what opens while that still comes moves away under the finger. */
    private fun openField() {
        phone.tapUntil("Send", HINT)
        var before: Rect? = null
        phone.waitUntil({ "the keyboard never stands still" }) {
            val now = phone.placeOfField().takeIf { keyboardHeight() > 0 }
            (now != null && now == before).also { before = now }
        }
    }

    /** Above Android's own bar. The first keyboard of an emulator can be no higher than that, and grows seconds later. */
    private fun keyboardHeight(): Int {
        val screens = activities().map { it.window.decorView }
        var height = 0
        instrumentation.runOnMainSync {
            height =
                screens.maxOf {
                    val insets = it.rootWindowInsets ?: return@maxOf 0
                    val bar = insets.getInsets(WindowInsets.Type.navigationBars()).bottom
                    insets.getInsets(WindowInsets.Type.ime()).bottom - bar
                }
        }
        return height
    }

    private fun openPlus(row: String) {
        openField()
        phone.tapUntil(row, "Add photos or files")
        phone.tap(row)
    }

    /** One of Android's buttons for chosen words. What doesn't fit stands behind the dots. */
    private fun pick(button: String) {
        phone.waitFor("Copy|Paste")
        if (!phone.isThere(button)) phone.tap("More options")
        phone.tap(button)
    }

    /** The first Back is the menu's, although Android gives it to the keyboard. */
    @Test
    fun aMenuClosesBeforeTheKeyboard() {
        openField()
        phone.waitUntil({ "the keyboard never came" }) { phone.hasKeyboard }
        phone.tapUntil("Camera", "Add photos or files")
        phone.press("KEYCODE_BACK")
        phone.waitWithout("Camera")
        phone.waitFor("Add photos or files")
        assertTrue("the keyboard went with the menu", phone.hasKeyboard)
        phone.press("KEYCODE_BACK")
        phone.waitUntil({ "the keyboard stays" }) { !phone.hasKeyboard }
        phone.waitFor(HINT)
    }

    @Test
    fun aHeldWordHasAndroidsBar() {
        openField()
        phone.write(PARITY)
        phone.hold(phone.placeOfLetter(PARITY.indexOf("parity") + 2))
        phone.waitFor("Cut")
        phone.save("windows-012")
        pick("Copy")
        phone.waitUntil { "${clipboard.primaryClip?.getItemAt(0)?.text}" == "parity" }
    }

    @Test
    fun aCopiedPictureIsPasted() {
        val picture = keepPicture("Working rows.png", samples.screenshot)
        val copied = ClipData.newUri(context.contentResolver, "", picture)
        copied.description.extras = PersistableBundle().apply { putBoolean(NO_PREVIEW, true) }
        instrumentation.runOnMainSync { clipboard.setPrimaryClip(copied) }
        openField()
        phone.hold(phone.placeOfField())
        phone.waitFor("Paste")
        phone.save("windows-029")
        phone.tap("Paste")
        phone.waitFor("Remove .*")
        phone.save("windows-029-pasted")
    }

    @Test
    fun aPillIsCopiedWithTheWords() {
        openField()
        phone.write("use the same curve as in @run")
        phone.tap(".*run-stream\\.tsx.*")
        phone.waitWithout(".*loader\\.tsx.*")
        phone.hold(phone.placeOfLetter("use the sa".length))
        pick("Select all")
        phone.waitFor("Copy")
        phone.save("windows-064")
        phone.tap("Copy")
        phone.waitUntil({ "copied: ${clipboard.primaryClip}" }) {
            val copied = "${clipboard.primaryClip?.getItemAt(0)?.text}".trim()
            copied == "use the same curve as in desktop/src/renderer/shared/ui/run-stream.tsx"
        }
    }

    @Test
    fun photosStandBelowTheField() {
        assumeTrue("the photos don't fit into the app on this Android", hasPhotoPanel)
        repeat(PHOTOS) { keepPicture("photo-$it.png", samples.photo(it)) }
        keepPicture("Screenshot.png", samples.screenshot)
        openPlus("Photos")

        // Android exposes the grid to accessibility while the keyboard can still take its taps.
        fun tapPhoto(index: Int) {
            val photos = phone.waitForAll(PHOTO) { it.size > index && keyboardHeight() <= 0 }
            phone.tap(photos[index])
        }
        tapPhoto(0)
        phone.waitFor("Remove .*")
        phone.save("windows-016")
        tapPhoto(2)
        phone.waitUntil { phone.waitForAll("Remove .*").size == 2 }
        tapPhoto(4)
        phone.waitUntil { phone.waitForAll("Remove .*").size == 3 }
        phone.save("windows-017")
    }

    @Test
    fun theCameraTakesAPicture() {
        assumeTrue("no camera", context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY))
        openPlus("Camera")
        phone.waitUntil({ "the camera never came" }) {
            // It asks a few things of its own the first time.
            val question = CAMERA_QUESTIONS.firstOrNull(phone::isThere)
            if (question != null) phone.tap(question)
            question == null && phone.isThere(SHUTTER)
        }
        phone.save("windows-018")
        phone.tap(SHUTTER)
        phone.tap("Done|Review done")
        phone.waitFor("Remove .*")
        phone.save("windows-018-taken")
    }

    @Test
    fun aBlockedCameraIsAndroidsQuestion() {
        assumeTrue("no camera", context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY))
        phone.run("cmd sensor_privacy enable 0 camera")
        try {
            openPlus("Camera")
            phone.waitUntil({ "Android never asked" }) {
                val question = CAMERA_QUESTIONS.firstOrNull(phone::isThere)
                if (question != null) phone.tap(question)
                phone.isThere("Unblock.*")
            }
            phone.save("windows-019")
            phone.tap(CANCEL)
        } finally {
            phone.run("cmd sensor_privacy disable 0 camera")
        }
    }

    @Test
    fun twoFilesAreChosen() {
        keepText("spec.md", "text/markdown")
        keepText("measurements.csv", "text/csv")
        openPlus("Files")
        phone.hold(phone.waitFor("spec\\.md"))
        phone.waitFor("1 selected")
        phone.tap("measurements\\.csv")
        phone.waitFor("2 selected")
        phone.save("windows-020")
        phone.tap("Select|SELECT|Open|OPEN")
        phone.waitFor("Remove spec\\.md")
        phone.waitFor("Remove measurements\\.csv")
        phone.save("windows-020-chosen")
    }

    @Test
    fun picturesAreDraggedFromAnotherApp() {
        assumeTrue("only the newest Android puts apps side by side for a test", Build.VERSION.SDK_INT >= NEWEST)
        val sample = activities().single().taskId
        phone.run("am start -n ${instrumentation.context.packageName}/${OtherGallery::class.java.name}")
        phone.waitFor("picture-0\\.png")
        phone.run("dumpsys activity service SystemUIService WMShell splitscreen moveToSideStage $sample 0")
        phone.waitFor(HINT)
        phone.drag(from = phone.waitFor("picture-0\\.png"), to = phone.waitFor(HINT)) {
            phone.waitFor("Drop to attach")
            phone.save("windows-027")
        }
        phone.waitFor("Remove picture-0\\.png")
        phone.waitFor("Remove picture-1\\.png")
        phone.save("windows-027-dropped")
    }

    @Test
    fun aScreenshotIsSharedWithAChat() {
        val shortcuts = context.getSystemService(ShortcutManager::class.java)
        phone.waitUntil({ "Android has no shortcut for $WORKSPACE" }) {
            shortcuts.dynamicShortcuts.any { it.shortLabel.toString() == WORKSPACE }
        }
        phone.press("KEYCODE_HOME")
        phone.waitWithout(HINT)
        phone.press("KEYCODE_SYSRQ")
        // Android dismisses the screenshot controls on a timer. Encode the PNG after tapping Share.
        val share = phone.waitFor("Share.*")
        val controls = phone.capture()
        phone.tap(share)
        Screenshots.save(controls, "windows-024")
        shareAgainUntilTheWorkspaceIsThere()
        phone.save("windows-031")
        phone.tap(WORKSPACE)
        phone.waitFor("(?s).*$CHAT.*")
        phone.waitFor("Remove .*")
        phone.save("windows-031-shared")
    }

    /** On a slow phone Android can show its window before the shortcuts arrive. */
    private fun shareAgainUntilTheWorkspaceIsThere() {
        val picture = lazy { keepPicture("shared.png", samples.photo(0)) }
        phone.waitUntil({ "“$WORKSPACE” never stood in the share window" }) {
            if (phone.isThere(WORKSPACE)) return@waitUntil true
            if (phone.isThere(NO_CHATS)) {
                phone.press("KEYCODE_BACK")
                phone.waitWithout(NO_CHATS)
                val share = Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, picture.value)
                val window = Intent.createChooser(share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), null)
                context.startActivity(window.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            false
        }
    }

    @Test
    fun aBigUploadIsInTheNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            phone.run("pm grant ${context.packageName} ${Manifest.permission.POST_NOTIFICATIONS}")
        }
        var cancelled = 0
        lateinit var background: BackgroundUpload
        instrumentation.runOnMainSync {
            background = BackgroundUpload(context, android.R.drawable.stat_sys_upload) { cancelled++ }
            background.show(BigUpload("film-of-home.mp4", CHAT, 173_400_000, 411_600_000))
        }
        try {
            // The network of an emulator isn't always good enough for the job.
            phone.run("cmd jobscheduler run -f ${context.packageName} 40")
            phone.press("KEYCODE_HOME")
            phone.run("cmd statusbar expand-notifications")
            phone.waitFor("Uploading film-of-home\\.mp4")
            phone.save("windows-040")
            if (!phone.isThere(CANCEL)) phone.tap("Expand")
            phone.tap(CANCEL)
            phone.waitUntil { cancelled == 1 }
        } finally {
            instrumentation.runOnMainSync { background.show(null) }
            phone.run("cmd statusbar collapse")
        }
    }

    @Test
    fun androidAsksForTheMicrophone() {
        val right = Manifest.permission.RECORD_AUDIO
        assumeTrue("a person said yes before", context.checkSelfPermission(right) == PackageManager.PERMISSION_DENIED)
        // A tap on the microphone asks the same, but only on a phone that can recognise words.
        val activity = activities().single()
        instrumentation.runOnMainSync { activity.requestPermissions(arrayOf(right), 1) }
        phone.waitFor("Allow .*record audio\\?")
        phone.save("windows-075")
        phone.press("KEYCODE_BACK")
        assertEquals(PackageManager.PERMISSION_DENIED, context.checkSelfPermission(right))
        assertTrue(phone.waitFor(HINT).height() > 0)
    }

    private companion object {
        val DOWNLOADS: Uri = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        const val HINT = "Send follow up"
        const val WORKSPACE = "iOS native redesign"
        const val CHAT = "Working rows"
        const val NO_CHATS = "No recommended people to share with"
        const val NEWEST = 37
        const val PARITY = "Run the parity tests again and fix what fails"
        const val PHOTOS = 8

        /** Android's own window about the copy lies over the field for a while. An emulator can leave it out. */
        const val NO_PREVIEW = "com.android.systemui.SUPPRESS_CLIPBOARD_OVERLAY"

        /** What the photos of Android say about one of them. */
        const val PHOTO = "(?i).*(photo|image|media|screenshot).* taken .*"
        const val SHUTTER = "Shutter"
        const val CANCEL = "(?i)cancel"
        val CAMERA_QUESTIONS =
            listOf(
                "Next|NEXT",
                "While using the app",
                "Only this time",
                "No thanks|NO THANKS",
                "Got it|GOT IT",
                "Deny|Don’t allow",
            )
    }
}
