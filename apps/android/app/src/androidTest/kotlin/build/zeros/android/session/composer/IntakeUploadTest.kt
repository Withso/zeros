package build.zeros.android.session.composer

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.os.Build
import android.os.ParcelFileDescriptor
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.composer.Composer
import build.zeros.composer.intake.BackgroundUpload
import build.zeros.composer.intake.BigUpload
import build.zeros.composer.rememberComposer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** The notification of a big file, frame 40. Only a real Android starts the services behind it. */
@RunWith(AndroidJUnit4::class)
class IntakeUploadTest {
    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private var cancelled = 0
    private val background = BackgroundUpload(context, android.R.drawable.stat_sys_upload) { cancelled++ }
    private val film = BigUpload("film-of-home.mp4", "Working rows", 173_400_000, 411_600_000)

    private val notice: Notification?
        get() =
            context
                .getSystemService(NotificationManager::class.java)
                .activeNotifications
                .map { it.notification }
                .firstOrNull { it.channelId == "uploads" }

    private fun show(upload: BigUpload?) = rule.runOnUiThread { background.show(upload) }

    @Before
    fun allowNotifications() {
        assumeTrue(Build.FINGERPRINT != "robolectric")
        grantUploadNotifications()
    }

    @After
    fun finish() = show(null)

    @Test
    fun aBigUploadIsInTheNotifications() {
        show(film)
        waitForNotice()
        val extras = notice!!.extras
        assertEquals("Uploading film-of-home.mp4", extras.getString(Notification.EXTRA_TITLE))
        assertEquals("Working rows · 173 of 412 MB", extras.getString(Notification.EXTRA_TEXT))
        assertEquals(42, extras.getInt(Notification.EXTRA_PROGRESS))

        show(film.copy(sent = 300_000_000))
        rule.waitUntil(timeoutMillis = 20_000) { notice?.extras?.getInt(Notification.EXTRA_PROGRESS) == 72 }

        val cancel = notice!!.actions.single()
        assertEquals("Cancel", cancel.title)
        cancel.actionIntent.send()
        rule.waitUntil(timeoutMillis = 20_000) { cancelled == 1 }

        show(null)
        rule.waitUntil(timeoutMillis = 20_000) { notice == null }
    }

    @Test
    fun itGoesWithTheSignOut() {
        lateinit var desk: FakeDesk
        lateinit var composer: Composer
        rule.runOnUiThread { desk = FakeDesk(rule.activity) }
        desk.workspace.isTaking.value = false
        rule.setContent {
            composer = rememberComposer(desk.composers, desk.chat, desk.link, desk.place, desk.session)
        }
        rule.runOnIdle {
            composer.add(listOf(desk.other.offer(ByteArray(11_000_000), "film-of-home.mp4", "video/mp4")))
        }
        rule.waitUntil(timeoutMillis = 20_000) { composer.look.value.takesLong }
        waitForNotice()
        rule.runOnUiThread { desk.close() }
        rule.waitUntil(timeoutMillis = 20_000) { notice == null }
    }

    private fun waitForNotice() {
        runUploadJob(context.packageName)
        // Android 12 waits ten seconds, in case the work is short.
        rule.waitUntil(timeoutMillis = 30_000) { notice != null }
    }
}

internal fun grantUploadNotifications() {
    if (Build.FINGERPRINT != "robolectric" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.uiAutomation
            .grantRuntimePermission(instrumentation.targetContext.packageName, Manifest.permission.POST_NOTIFICATIONS)
    }
}

internal fun runUploadJob(packageName: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        // The network of an emulator isn't always good enough for the job.
        val run = "cmd jobscheduler run -f $packageName 40"
        val answer = InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(run)
        ParcelFileDescriptor.AutoCloseInputStream(answer).bufferedReader().forEachLine {}
    }
}
