package build.zeros.android

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.AndroidComposeTestRule

/** Gives the empty test activity the window of the app. The debug manifest has the rest of it. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.useAppWindow() {
    runOnUiThread { activity.useWholeScreen() }
}
