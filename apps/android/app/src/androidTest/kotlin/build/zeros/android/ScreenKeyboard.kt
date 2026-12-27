package build.zeros.android

import android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY
import android.os.Build
import android.os.ParcelFileDescriptor.AutoCloseInputStream
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.rules.ExternalResource

/** An emulator can have a real keyboard, and then Android shows none on the screen. With this rule it does. */
class ScreenKeyboard : ExternalResource() {
    override fun before() = show(true)

    override fun after() = show(false)

    private fun show(isAlways: Boolean) {
        if (Build.FINGERPRINT == "robolectric") return
        val phone = InstrumentationRegistry.getInstrumentation().getUiAutomation(FLAG_DONT_USE_ACCESSIBILITY)
        val setting = "settings put secure show_ime_with_hard_keyboard ${if (isAlways) 1 else 0}"
        val answer = AutoCloseInputStream(phone.executeShellCommand(setting)).bufferedReader().use { it.readText() }
        check(answer.isEmpty()) { answer }
    }
}
