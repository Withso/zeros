package build.zeros.android

import android.view.WindowInsets
import android.view.WindowInsetsAnimation
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.WindowInsets
import androidx.compose.ui.test.then
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.core.graphics.Insets
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsCompat.Type

/**
 * The phone of the approved drawings, with its edges and the small text that is set on it, so that a picture of
 * [content] can be laid beside one of them.
 */
@Composable
internal fun OnPhone(
    /** How far the keyboard reaches up from the end of the screen. */
    keyboard: Dp = 0.dp,
    fontScale: Float = SMALL_TEXT,
    content: @Composable () -> Unit,
) {
    val insets =
        with(LocalDensity.current) {
            WindowInsetsCompat
                .Builder()
                .setInsets(Type.statusBars(), Insets.of(0, 44.dp.roundToPx(), 0, 0))
                .setInsets(Type.navigationBars(), Insets.of(0, 0, 0, 24.dp.roundToPx()))
                .setInsets(Type.ime(), Insets.of(0, 0, 0, keyboard.roundToPx()))
                .build()
        }
    val window = LocalView.current.rootView
    DisposableEffect(window) {
        window.setWindowInsetsAnimationCallback(StandStill)
        onDispose { window.setWindowInsetsAnimationCallback(null) }
    }
    DeviceConfigurationOverride(
        DeviceConfigurationOverride.WindowInsets(insets) then DeviceConfigurationOverride.FontScale(fontScale),
        content,
    )
}

/**
 * The phone has a keyboard of its own, which comes up when a test writes. The edges above don't hold it back while it
 * moves, so it would push the screen up and down again, and a tap in that moment would miss.
 */
private object StandStill : WindowInsetsAnimation.Callback(DISPATCH_MODE_STOP) {
    override fun onProgress(
        insets: WindowInsets,
        runningAnimations: List<WindowInsetsAnimation>,
    ): WindowInsets = insets
}

internal const val SMALL_TEXT = 0.888f
