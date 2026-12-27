package build.zeros.android

import android.graphics.Insets
import android.view.WindowInsets
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.AndroidComposeTestRule

/** Tells the app that a keyboard came or went. That of Android 17 has no [height] beside a real keyboard. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.tellKeyboard(
    isShown: Boolean,
    height: Int = 0,
) {
    runOnUiThread {
        val insets =
            WindowInsets
                .Builder()
                .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, if (isShown) height else 0))
                .setVisible(WindowInsets.Type.ime(), isShown)
        activity.window.decorView.dispatchApplyWindowInsets(insets.build())
    }
    waitForIdle()
}
