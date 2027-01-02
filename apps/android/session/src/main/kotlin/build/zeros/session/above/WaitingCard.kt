package build.zeros.session.above

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

public class WaitingButton(
    public val label: String,
    public val onClick: () -> Unit,
)

@Composable
public fun WaitingCard(
    words: String,
    line: String,
    running: Boolean,
    modifier: Modifier = Modifier,
    button: WaitingButton? = null,
    isError: Boolean = false,
    onHold: (() -> Unit)? = null,
    content: (@Composable () -> Unit)? = null,
) {
    // The elapsed time in the line can change every second.
    AboveLines(button?.label, modifier) {
        WaitingContent(
            listOfNotNull(words.preview().ifEmpty { null }),
            line,
            running,
            button,
            isError,
            Modifier,
            onHold,
            content,
        )
    }
}

@Composable
internal fun WaitingContent(
    words: List<String>,
    line: String,
    running: Boolean,
    button: WaitingButton?,
    isError: Boolean,
    modifier: Modifier,
    onHold: (() -> Unit)? = null,
    content: (@Composable () -> Unit)? = null,
) {
    val large = isLargeType()
    // A line of its own needs less room than the two of a message.
    val isLow = words.isEmpty() && content == null
    val end =
        when {
            isLow -> 8.dp
            button != null -> 10.dp
            else -> 16.dp
        }
    Column(
        modifier
            .fillMaxWidth()
            .heightIn(min = if (isLow) 48.dp else 60.dp)
            .then(if (onHold != null) Modifier.hold(onHold) else Modifier)
            .padding(start = if (isLow) 14.dp else 16.dp, end = end)
            .padding(vertical = if (isLow) 8.dp else 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
    ) {
        content?.invoke()
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                for (text in words) {
                    Text(
                        text.withShortWords(),
                        color = ZerosColors.fg1,
                        style = ZerosType.body,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (running && button == null && !isError) ZerosLoader(size = 13.dp, color = ZerosColors.fg3)
                    Text(
                        line.withShortWords(),
                        color = if (isError) ZerosColors.redText else ZerosColors.fg3,
                        style = ZerosType.small,
                    )
                }
            }
            if (!large && button != null) {
                LineButton(button.label, button.onClick, height = if (isLow) 32.dp else 36.dp)
            }
        }
        if (large && button != null) LineButton(button.label, button.onClick, Modifier.align(Alignment.End))
    }
}

@Composable
private fun Modifier.hold(onHold: () -> Unit): Modifier {
    val current by rememberUpdatedState(onHold)
    val haptics = LocalHapticFeedback.current
    val label = stringResource(R.string.above_queue_more)
    return pointerInput(haptics) {
        detectTapGestures(onLongPress = {
            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            current()
        })
    }.semantics(mergeDescendants = true) {
        onLongClick(label) {
            current()
            true
        }
    }
}

internal fun String.preview(): String = trimStart().take(LINE).trimEnd().replace(Spaces, " ")

private val Spaces = Regex("\\s+")
private const val LINE = 300
