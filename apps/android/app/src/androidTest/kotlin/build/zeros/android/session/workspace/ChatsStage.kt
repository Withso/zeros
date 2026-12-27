package build.zeros.android.session.workspace

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogWindowProvider
import build.zeros.android.OnPhone
import build.zeros.android.Screenshots
import build.zeros.android.useAppWindow
import build.zeros.design.ZerosTheme

/** The phone of the drawings, for whole screens and for a dialog on one. */
internal class ChatsStage(
    private val compose: AndroidComposeTestRule<*, out ComponentActivity>,
) {
    var fontScale by mutableFloatStateOf(DRAWN_TEXT)

    fun show(
        keyboard: Dp = 0.dp,
        content: @Composable () -> Unit,
    ) {
        compose.useAppWindow()
        compose.setContent {
            OnPhone(keyboard) {
                CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                    ZerosTheme(content)
                }
            }
        }
    }

    /** Keeps a picture under the number that the frame has in the design. */
    fun save(name: String): Unit = Screenshots.save(compose.pictureWithDialogs(), "session-$name")
}

/**
 * The whole screen of [OnPhone]. A dialog is a window of its own and draws itself on the picture of the screen, in the
 * place that it asks Android for.
 */
internal fun AndroidComposeTestRule<*, out ComponentActivity>.pictureWithDialogs(): Bitmap {
    waitForIdle()
    val screen = onAllNodes(isRoot())[0].captureToImage().asAndroidBitmap()
    val picture = screen.copy(Bitmap.Config.ARGB_8888, true)
    onAllNodes(isDialog()).fetchSemanticsNodes().forEach { dialog ->
        val view = (dialog.root as ViewRootForTest).view
        runOnUiThread { Canvas(picture).draw(view) }
    }
    return picture
}

private fun Canvas.draw(dialog: View) {
    val place = generateSequence(dialog) { it.parent as? View }.firstNotNullOf { it as? DialogWindowProvider }
    val attributes = place.window.attributes
    drawColor(Color.argb(attributes.dimAmount, 0f, 0f, 0f))
    val statusBar = 44 * dialog.resources.displayMetrics.density
    translate((width - dialog.width) / 2f, statusBar + attributes.y)
    dialog.draw(this)
}
