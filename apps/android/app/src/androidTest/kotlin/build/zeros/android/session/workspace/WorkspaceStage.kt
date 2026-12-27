package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import build.zeros.android.Screenshots
import build.zeros.android.useAppWindow
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme

/** The size of text in the drawings, which is the one of the phone they were made for. */
internal const val DRAWN_TEXT = .888f

/** Shows one part of the session, alone and in the size of the drawings. */
internal class WorkspaceStage(
    private val compose: AndroidComposeTestRule<*, out ComponentActivity>,
) {
    var fontScale by mutableFloatStateOf(DRAWN_TEXT)

    fun show(content: @Composable () -> Unit) {
        compose.useAppWindow()
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                ZerosTheme { Box(Modifier.fillMaxSize().background(ZerosColors.bg1)) { content() } }
            }
        }
    }

    /** Keeps a picture under the number that the frame has in the design. */
    fun save(name: String) {
        compose.waitForIdle()
        // A dialog is a window of its own, so its picture holds only the dialog.
        val dialogs = compose.onAllNodes(isDialog()).fetchSemanticsNodes()
        val picture =
            if (dialogs.isEmpty()) {
                compose.onRoot().captureToImage()
            } else {
                compose.onAllNodes(isRoot())[1].captureToImage()
            }
        Screenshots.save(picture.asAndroidBitmap(), "session-$name")
    }
}
