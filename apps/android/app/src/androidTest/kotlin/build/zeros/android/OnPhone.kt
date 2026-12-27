package build.zeros.android

import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalDensity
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
    DeviceConfigurationOverride(
        DeviceConfigurationOverride.WindowInsets(insets) then DeviceConfigurationOverride.FontScale(SMALL_TEXT),
        content,
    )
}

private const val SMALL_TEXT = 0.888f
