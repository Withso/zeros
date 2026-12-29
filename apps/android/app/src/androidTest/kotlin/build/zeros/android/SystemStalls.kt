package build.zeros.android

import android.accessibilityservice.AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
import android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
import android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY
import android.os.ParcelFileDescriptor.AutoCloseInputStream
import android.os.SystemClock
import android.util.Log
import android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.runner.Description
import org.junit.runner.notification.RunListener

/**
 * An emulator on a busy computer often says "System UI isn't responding" when it starts. As long as that window stands,
 * no other one has the focus: nothing can be pasted, and no keyboard comes. So this taps "Wait" in it before a test. One
 * about Zeros stays, because that is a fault of the app. The build file names this class.
 */
class SystemStalls : RunListener() {
    private val phone = InstrumentationRegistry.getInstrumentation()

    override fun testStarted(description: Description) {
        repeat(TRIES) {
            val stalled = stalled()
            if (stalled.isEmpty()) return
            Log.w(TAG, "$stalled before ${description.displayName}")
            if (stalled.any { it.startsWith(ZEROS) }) return
            tapWait()
            SystemClock.sleep(PAUSE)
        }
    }

    /**
     * The programs that Android has such a window for. This leaves the help for people who can't see the screen off,
     * because the app behaves differently with it.
     */
    private fun stalled(): List<String> {
        val windows = phone.getUiAutomation(FLAG_DONT_USE_ACCESSIBILITY).executeShellCommand("dumpsys window windows")
        val text = AutoCloseInputStream(windows).bufferedReader().use { it.readText() }
        return STALLED.findAll(text).map { it.groupValues[1] }.toList()
    }

    private fun tapWait() {
        val automation = phone.uiAutomation
        automation.serviceInfo =
            automation.serviceInfo.apply { flags = flags or FLAG_RETRIEVE_INTERACTIVE_WINDOWS or FLAG_REPORT_VIEW_IDS }
        automation.windows
            .mapNotNull { it.root }
            .flatMap { it.findAccessibilityNodeInfosByViewId("android:id/aerr_wait") }
            .forEach { it.performAction(ACTION_CLICK) }
    }

    private companion object {
        const val TAG = "SystemStalls"
        const val ZEROS = "build.zeros"
        val STALLED = Regex("""Window\{\S+ \S+ Application Not Responding: ([^\s}]+)\}:""")
        const val TRIES = 10
        const val PAUSE = 1_000L
    }
}
