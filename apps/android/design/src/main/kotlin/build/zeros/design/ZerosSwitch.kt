package build.zeros.design

import androidx.compose.material3.LocalMinimumInteractiveComponentSize
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import kotlin.math.roundToInt

/** Google's switch in our colors and a little smaller, 44 x 27. Its place for a finger is still 48 high. */
@Composable
public fun ZerosSwitch(
    isOn: Boolean,
    onChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    isEnabled: Boolean = true,
) {
    Switch(isOn, onChange, modifier.smaller(), enabled = isEnabled, colors = colors())
}

/** Only the picture of a switch, for a row that is the switch itself. */
@Composable
public fun SwitchPicture(
    isOn: Boolean,
    isEnabled: Boolean = true,
) {
    CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides Dp.Unspecified) {
        Switch(isOn, null, Modifier.clearAndSetSemantics {}.smaller(), enabled = isEnabled, colors = colors())
    }
}

@Composable
private fun colors() =
    SwitchDefaults.colors(
        checkedThumbColor = ZerosColors.primaryButtonFg,
        checkedTrackColor = ZerosColors.fg1,
        checkedBorderColor = Color.Transparent,
        uncheckedThumbColor = ZerosColors.fg3,
        uncheckedTrackColor = ZerosColors.border2,
        uncheckedBorderColor = ZerosColors.bg4,
        disabledCheckedThumbColor = ZerosColors.bg2,
        disabledCheckedTrackColor = ZerosColors.bg5,
        disabledUncheckedThumbColor = ZerosColors.bg4,
        disabledUncheckedTrackColor = ZerosColors.bg2,
        disabledUncheckedBorderColor = ZerosColors.bg4,
    )

/** Google gives a switch no other size than 52 x 32. */
private fun Modifier.smaller(): Modifier =
    layout { measurable, constraints ->
        val switch = measurable.measure(constraints.copy(minWidth = 0, minHeight = 0))
        layout((switch.width * SCALE).roundToInt(), (switch.height * SCALE).roundToInt()) {
            switch.placeWithLayer(0, 0) {
                scaleX = SCALE
                scaleY = SCALE
                transformOrigin = TransformOrigin(0f, 0f)
            }
        }
    }

private const val SCALE = 44f / 52f
