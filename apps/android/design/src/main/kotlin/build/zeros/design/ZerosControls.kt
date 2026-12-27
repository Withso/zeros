package build.zeros.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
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
    isEnabled: Boolean = true,
    height: Dp = HIGH,
) {
    Button(
        onClick = onClick,
        modifier = modifier.fillMaxWidth().heightIn(min = height),
        enabled = isEnabled && !busy,
        shape = CircleShape,
        colors =
            ButtonDefaults.buttonColors(
                containerColor = ZerosColors.fg1,
                contentColor = ZerosColors.primaryButtonFg,
                disabledContainerColor = ZerosColors.selectedBg,
                disabledContentColor = if (busy) ZerosColors.fg2 else ZerosColors.bg5,
            ),
        contentPadding = PaddingValues(horizontal = 24.dp, vertical = 8.dp),
    ) {
        if (busy) ZerosLoader(Modifier.padding(end = 12.dp))
        Text(text, style = if (height < HIGH) SMALLER else ZerosType.label)
    }
}

/**
 * A short word at the top of a screen that goes away by itself, always on one line. With [onClick], a tap does something
 * about it, and [action] says what. A name that is too long loses its end, but never the [end] of the sentence.
 * [spoken] says it whole where [text] is cut already.
 */
@Composable
public fun ZerosPill(
    text: String,
    modifier: Modifier = Modifier,
    end: String = "",
    action: String? = null,
    spoken: String? = null,
    onClick: (() -> Unit)? = null,
) {
    val lines = if (LocalDensity.current.fontScale >= 1.5f) Int.MAX_VALUE else 1
    Box(modifier.heightIn(min = 44.dp).padding(horizontal = 16.dp), contentAlignment = Alignment.Center) {
        Row(
            Modifier
                .clip(PILL)
                .background(ZerosColors.bg2)
                .border(1.dp, ZerosColors.border2, PILL)
                .then(if (onClick == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onClick))
                .semantics(mergeDescendants = true) {
                    // The title is read when the pill appears, and the live region when its words change.
                    paneTitle = spoken ?: (text + end)
                    liveRegion = LiveRegionMode.Polite
                }.heightIn(min = 32.dp)
                .padding(horizontal = 15.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text,
                Modifier.weight(1f, fill = false).semantics { spoken?.let { contentDescription = it } },
                ZerosColors.fg2,
                textAlign = TextAlign.Center,
                overflow = TextOverflow.Ellipsis,
                maxLines = lines,
                style = ZerosType.small,
            )
            if (end.isNotEmpty()) Text(end, color = ZerosColors.fg2, maxLines = 1, style = ZerosType.small)
            if (action != null) {
                Text(
                    action,
                    Modifier.padding(start = 12.dp),
                    ZerosColors.fg1,
                    maxLines = 1,
                    style = ZerosType.smallLabel,
                )
            }
        }
    }
}

/** Round at the ends of one line, and not more than that around several. */
private val PILL = RoundedCornerShape(20.dp)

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
            if (action != null) {
                ZerosSmallButton(
                    text = action,
                    onClick = onAction,
                    modifier = Modifier.widthIn(min = 140.dp),
                    busy = busy,
                    height = 40.dp,
                    side = 24.dp,
                )
            }
        }
    }
}

public enum class ZerosButtonLook {
    /** The answer most people want. At most one stands in a card. */
    Main,
    Quiet,

    /** Without a ground, next to another one. */
    Plain,
}

/** A small button in a card, in a row or below a line. While [busy], it shows the loader and can't be pressed. */
@Composable
public fun ZerosSmallButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    look: ZerosButtonLook = ZerosButtonLook.Quiet,
    isEnabled: Boolean = true,
    busy: Boolean = false,
    height: Dp = 36.dp,
    /** Between the words and both ends. */
    side: Dp = if (look == ZerosButtonLook.Plain) 8.dp else 14.dp,
) {
    val ground =
        when (look) {
            ZerosButtonLook.Main -> ZerosColors.fg1
            ZerosButtonLook.Quiet -> ZerosColors.selectedBg
            ZerosButtonLook.Plain -> Color.Transparent
        }
    val words =
        when (look) {
            ZerosButtonLook.Main -> ZerosColors.primaryButtonFg
            ZerosButtonLook.Quiet -> ZerosColors.fg1
            ZerosButtonLook.Plain -> ZerosColors.fg2
        }
    Button(
        onClick = onClick,
        modifier = modifier.heightIn(min = height),
        enabled = isEnabled && !busy,
        shape = CircleShape,
        colors =
            ButtonDefaults.buttonColors(
                containerColor = ground,
                contentColor = words,
                disabledContainerColor = if (busy) ground else ZerosColors.selectedBg,
                disabledContentColor = if (busy) words else ZerosColors.bg5,
            ),
        contentPadding = PaddingValues(horizontal = side, vertical = 6.dp),
    ) {
        // The button keeps its size and its name.
        Box(contentAlignment = Alignment.Center) {
            Text(text, Modifier.alpha(if (busy) 0f else 1f), maxLines = 1, style = ZerosType.smallLabel)
            if (busy) ZerosLoader()
        }
    }
}

private const val QUIET_TOP = 344f / 892

private val HIGH = 56.dp

/** Lower buttons stand inside a card or a sheet. */
private val SMALLER = ZerosType.text.copy(fontWeight = ZerosType.label.fontWeight)
