package build.zeros.android

import android.graphics.Insets
import android.view.WindowInsets
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.AndroidComposeTestRule

/** Tells the app that a keyboard came or went. It has no height, like that of Android 17 beside a real keyboard. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.tellKeyboard(isShown: Boolean) {
    runOnUiThread {
        val insets =
            WindowInsets
                .Builder()
                .setInsets(WindowInsets.Type.ime(), Insets.NONE)
                .setVisible(WindowInsets.Type.ime(), isShown)
        activity.window.decorView.dispatchApplyWindowInsets(insets.build())
    }
    waitForIdle()
}
