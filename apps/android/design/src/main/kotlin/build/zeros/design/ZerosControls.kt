package build.zeros.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp

/** The one main action of a screen. While [busy], it shows the loader and can't be pressed. */
@Composable
public fun ZerosButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    busy: Boolean = false,
    height: Dp = 56.dp,
) {
    Button(
        onClick = onClick,
        modifier = modifier.fillMaxWidth().heightIn(min = height),
        enabled = !busy,
        shape = CircleShape,
        colors =
            ButtonDefaults.buttonColors(
                containerColor = ZerosColors.fg1,
                contentColor = ZerosColors.primaryButtonFg,
                disabledContainerColor = ZerosColors.selectedBg,
                disabledContentColor = ZerosColors.fg2,
            ),
        contentPadding = PaddingValues(horizontal = 24.dp, vertical = 8.dp),
    ) {
        if (busy) ZerosLoader(Modifier.padding(end = 12.dp))
        Text(text, style = ZerosType.label)
    }
}

/** A short word at the top of a screen that goes away by itself. With [onClick], a tap does something about it. */
@Composable
public fun ZerosPill(
    text: String,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
) {
    Box(modifier.heightIn(min = 48.dp).padding(horizontal = 24.dp), contentAlignment = Alignment.Center) {
        Text(
            text = text,
            modifier =
                Modifier
                    .semantics {
                        // The title is read when the pill appears, and the live region when its words change.
                        paneTitle = text
                        liveRegion = LiveRegionMode.Polite
                    }.clip(CircleShape)
                    .background(ZerosColors.bg2)
                    .border(1.dp, ZerosColors.border2, CircleShape)
                    .then(if (onClick == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onClick))
                    .padding(horizontal = 16.dp, vertical = 8.dp),
            color = ZerosColors.fg2,
            textAlign = TextAlign.Center,
            style = ZerosType.small,
        )
    }
}

/** A screen with nothing to show: one line, and at most one small button, which shows the loader while [busy]. */
@Composable
public fun ZerosQuiet(
    text: String,
    modifier: Modifier = Modifier,
    action: String? = null,
    busy: Boolean = false,
    /** What stands above this on the screen. The line has the same height on every quiet screen. */
    above: Dp = 0.dp,
    onAction: () -> Unit = {},
) {
    val top = LocalWindowInfo.current.containerDpSize.height * QUIET_TOP - above
    val place = with(LocalDensity.current) { top.roundToPx() }
    val alignment =
        remember(place) {
            Alignment { size, space, _ ->
                val middle = (space.height - size.height) / 2
                IntOffset((space.width - size.width) / 2, place.coerceAtMost(middle).coerceAtLeast(0))
            }
        }
    Box(modifier.fillMaxSize().padding(horizontal = 40.dp), contentAlignment = alignment) {
        Column(
            // 20 to the eye: the button takes 4 more than it shows.
            verticalArrangement = Arrangement.spacedBy(16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(text, color = ZerosColors.fg2, textAlign = TextAlign.Center, style = ZerosType.body)
            if (action != null) ZerosSmallButton(action, busy, onAction)
        }
    }
}

@Composable
private fun ZerosSmallButton(
    text: String,
    busy: Boolean,
    onClick: () -> Unit,
) {
    Button(
        onClick = onClick,
        modifier = Modifier.widthIn(min = 140.dp).heightIn(min = 40.dp),
        enabled = !busy,
        shape = CircleShape,
        colors =
            ButtonDefaults.buttonColors(
                containerColor = ZerosColors.selectedBg,
                contentColor = ZerosColors.fg1,
                disabledContainerColor = ZerosColors.selectedBg,
                disabledContentColor = ZerosColors.fg2,
            ),
        contentPadding = PaddingValues(horizontal = 24.dp, vertical = 8.dp),
    ) {
        // The button keeps its size and its name.
        Box(contentAlignment = Alignment.Center) {
            Text(text, Modifier.alpha(if (busy) 0f else 1f), style = ZerosType.smallLabel)
            if (busy) ZerosLoader()
        }
    }
}

private const val QUIET_TOP = 344f / 892
