package build.zeros.android

import android.app.UiAutomation.FLAG_DONT_USE_ACCESSIBILITY
import android.os.Build
import android.os.ParcelFileDescriptor.AutoCloseInputStream
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.rules.ExternalResource

/** An emulator can have a real keyboard, and then Android shows none on the screen. With this rule it does. */
class ScreenKeyboard : ExternalResource() {
    private var before = NOTHING

    override fun before() {
        if (Build.FINGERPRINT == "robolectric") return
        before = settings("get secure $NAME")
        settings("put secure $NAME 1")
        check(settings("get secure $NAME") == "1") { "Android keeps its keyboard away" }
    }

    /** Android 12's emulator shows it from the start, and without it the tests that follow would find another phone. */
    override fun after() {
        if (Build.FINGERPRINT == "robolectric") return
        settings(if (before == NOTHING) "delete secure $NAME" else "put secure $NAME $before")
    }

    private fun settings(what: String): String {
        val phone = InstrumentationRegistry.getInstrumentation().getUiAutomation(FLAG_DONT_USE_ACCESSIBILITY)
        return AutoCloseInputStream(
            phone.executeShellCommand("settings $what"),
        ).bufferedReader().use { it.readText().trim() }
    }

    private companion object {
        const val NAME = "show_ime_with_hard_keyboard"
        const val NOTHING = "null"
    }
}
