package build.zeros.android

import android.view.View
import androidx.activity.BackEventCompat
import androidx.activity.ComponentActivity
import androidx.activity.ComponentDialog
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.window.DialogWindowProvider

/*
 * Back, given straight to the window that is open. Espresso's `pressBack` first waits until the window has the
 * focus, and an emulator sometimes never gives it.
 */

internal fun AndroidComposeTestRule<*, out ComponentActivity>.pressBack() {
    waitForIdle()
    runOnUiThread { activity.onBackPressedDispatcher.onBackPressed() }
    waitForIdle()
}

/** A finger swipes back from the left edge of the screen, as far as [progress], and stays there. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.swipeBack(progress: Float) {
    waitForIdle()
    runOnUiThread {
        with(activity.onBackPressedDispatcher) {
            dispatchOnBackStarted(BackEventCompat(0f, 0f, 0f, BackEventCompat.EDGE_LEFT))
            dispatchOnBackProgressed(BackEventCompat(0f, 0f, progress, BackEventCompat.EDGE_LEFT))
        }
    }
    waitForIdle()
}

/** The finger of [swipeBack] leaves the screen, or first turns round. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.endSwipe(turnsRound: Boolean = false) {
    runOnUiThread {
        with(activity.onBackPressedDispatcher) { if (turnsRound) dispatchOnBackCancelled() else onBackPressed() }
    }
    waitForIdle()
}

/** For a dialog, which is a window of its own. */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.pressBack(dialog: SemanticsNodeInteraction) {
    val content = (dialog.fetchSemanticsNode().root as ViewRootForTest).view
    val window =
        generateSequence(
            content,
        ) { it.parent as? View }.firstNotNullOf { (it as? DialogWindowProvider)?.window }
    runOnUiThread { (window.callback as ComponentDialog).onBackPressedDispatcher.onBackPressed() }
    waitForIdle()
}
