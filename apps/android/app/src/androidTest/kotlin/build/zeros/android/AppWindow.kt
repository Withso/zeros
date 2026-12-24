package build.zeros.android

import android.view.WindowManager.LayoutParams
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.ui.test.junit4.AndroidComposeTestRule

/**
 * Gives the empty test activity the window of the app: up to the edges, with what is above the keyboard still on screen.
 * Without it Android 12 pushes the whole screen up for a field at the bottom.
 */
@Suppress("DEPRECATION")
internal fun AndroidComposeTestRule<*, out ComponentActivity>.useAppWindow() {
    runOnUiThread {
        activity.enableEdgeToEdge()
        activity.window.setSoftInputMode(LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    }
}
