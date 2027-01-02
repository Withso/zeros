package build.zeros.session.above

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.changes.ReviewSummary
import build.zeros.core.pulls.PullStatus
import build.zeros.core.send.QueueRow
import build.zeros.core.turns.Background
import build.zeros.core.turns.Step
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosMotion
import build.zeros.design.ZerosType
import build.zeros.design.ZerosWorkingMark
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.session.chat.ReadingPlace
import build.zeros.session.chat.ToEnd
import build.zeros.session.chat.floats
import kotlinx.coroutines.currentCoroutineContext
import java.text.NumberFormat
import java.util.Locale

/** Keep the row centered on the field until it reaches the arrow. */
@Composable
internal fun PillRow(
    place: ReadingPlace?,
    content: @Composable () -> Unit,
) {
    val arrow = place?.takeIf { it.isAway }
    Layout(content = {
        content()
        if (arrow != null) ToEnd(arrow)
    }) { children, room ->
        val button =
            arrow?.let {
                children.last().measure(Constraints.fixed(48.dp.roundToPx(), 48.dp.roundToPx()))
            }
        val pills = if (button == null) children else children.dropLast(1)
        val gap = 8.dp.roundToPx()
        val end = room.maxWidth - (button?.width ?: 0)
        val available = (end - if (pills.size == 2) gap else 0).coerceAtLeast(0)
        var left = available
        val measured =
            pills.mapIndexed { index, pill ->
                val limit = if (pills.size == 2 && index == 0) available / 2 else left
                pill.measure(Constraints(maxWidth = limit, maxHeight = room.maxHeight)).also { left -= it.width }
            }
        val width = measured.sumOf { it.width } + if (measured.size == 2) gap else 0
        val height = maxOf(measured.maxOfOrNull { it.height } ?: 0, button?.height ?: 0)
        layout(room.maxWidth, if (height == 0) 0 else height + 4.dp.roundToPx()) {
            var x = minOf((room.maxWidth - width) / 2, end - width)
            for (pill in measured) {
                pill.placeRelative(x, (height - pill.height) / 2)
                x += pill.width + gap
            }
            button?.placeRelative(end, (height - button.height) / 2)
        }
    }
}

@Composable
internal fun Pill(
    onClick: (() -> Unit)?,
    trailingButton: Boolean = false,
    inset: Dp = 15.dp,
    content: @Composable RowScope.() -> Unit,
) {
    val presses = remember { MutableInteractionSource() }
    val hit =
        if (onClick == null) {
            Modifier.pointerInput(Unit) {}
        } else {
            Modifier.clickable(presses, indication = null, role = Role.Button, onClick = onClick)
        }
    Box(Modifier.heightIn(min = 48.dp).then(hit), contentAlignment = Alignment.Center) {
        Box(Modifier.floats()) {
            // A finger has more room than the pill, but only the pill answers.
            Box(Modifier.matchParentSize().clip(CircleShape).indication(presses, ripple()))
            Row(
                Modifier.heightIn(min = 40.dp).padding(start = inset, end = if (trailingButton) 0.dp else inset),
                Arrangement.spacedBy(7.dp),
                Alignment.CenterVertically,
                content,
            )
        }
    }
}

@Composable
internal fun BackgroundPill(
    background: Background,
    onOpen: () -> Unit,
) {
    val helpers = background.helpers.size
    val tasks = background.tasks.size
    val label =
        when {
            helpers == 0 -> pluralStringResource(R.plurals.session_tasks, tasks, tasks)
            tasks == 0 -> pluralStringResource(R.plurals.session_agents, helpers, helpers)
            else -> pluralStringResource(R.plurals.session_tasks, helpers + tasks, helpers + tasks)
        }
    Pill(onOpen) {
        if (background.helpers.any { it.state == Step.State.Running } ||
            background.tasks.any { it.state == Step.State.Running }
        ) {
            ZerosWorkingMark("background", size = 15.dp)
        } else {
            Icon(painterResource(build.zeros.design.R.drawable.ic_check), null, Modifier.size(15.dp), ZerosColors.fg3)
        }
        Text(label, color = ZerosColors.fg1, style = ZerosType.text)
    }
}

/** Send moves a single line into the count. Its accessible label and hit area stay in place. */
@Composable
internal fun Modifier.queueArrival(
    above: AboveState?,
    active: Boolean,
    visible: Boolean,
    rows: List<QueueRow>,
): Modifier {
    val sent = above?.sent
    val initial = remember(above, active) { sent }
    if (!active || sent == null || sent == initial) return this
    val lift = remember(sent) { Animatable(0f) }
    LaunchedEffect(lift) {
        if (visible && currentCoroutineContext()[MotionDurationScale]?.scaleFactor != 0f) {
            lift.snapTo(1f)
            lift.animateTo(0f, ZerosMotion.room)
        }
    }
    if (!visible || !lift.isRunning) return this
    val message = rows.firstOrNull { it.message.id == sent }?.message ?: return this
    val words = message.content.words()
    val measurer = rememberTextMeasurer()
    return drawWithCache {
        val preview =
            measurer.measure(
                words,
                ZerosType.text,
                overflow = TextOverflow.Ellipsis,
                maxLines = 1,
                constraints = Constraints(maxWidth = size.width.toInt()),
            )
        onDrawWithContent {
            val distance = lift.value
            if (distance > .1f) {
                drawText(preview, ZerosColors.fg1, Offset(0f, distance * 32.dp.toPx()), alpha = minOf(1f, distance * 4))
            } else {
                drawContent()
            }
        }
    }
}

@Composable
internal fun QueuePill(
    count: Int,
    modifier: Modifier = Modifier,
    onOpen: () -> Unit,
) {
    Pill(onOpen) {
        Icon(painterResource(R.drawable.ic_above_clock), null, Modifier.size(16.dp), ZerosColors.fg2)
        val label = pluralStringResource(R.plurals.session_queued, count, count)
        Text(label, modifier, color = ZerosColors.fg1, style = ZerosType.text)
    }
}

@Composable
internal fun ReviewPill(
    summary: ReviewSummary,
    paired: Boolean,
    onOpen: () -> Unit,
) {
    val status = summary.status
    val tone =
        when {
            summary.isDanger -> ZerosColors.redText
            status == PullStatus.Merged -> ZerosColors.violetText
            status == PullStatus.Ready -> ZerosColors.greenText
            else -> null
        }
    val showLines = status != PullStatus.Approval && !summary.isDanger
    val label = summary.label()
    Pill(onOpen) {
        if (summary.number != null) {
            val icon =
                when (status) {
                    PullStatus.Merged -> R.drawable.ic_session_merged
                    PullStatus.Closed -> R.drawable.ic_session_closed
                    else -> R.drawable.ic_chat_pull_request
                }
            Icon(painterResource(icon), null, Modifier.size(16.dp), tone ?: ZerosColors.fg2)
        }
        BoxWithConstraints {
            val style = ZerosType.text
            val measurer = rememberTextMeasurer()
            val plus = summary.additions?.takeIf { showLines && it > 0 }?.let { "+${shortCount(it)}" }
            val minus = summary.deletions?.takeIf { showLines && it > 0 }?.let { "−${shortCount(it)}" }
            val counts = listOfNotNull(plus, minus)
            // A pair leaves space on both sides before spending the rest on optional counts.
            val lineRoom = constraints.maxWidth - with(LocalDensity.current) { if (paired) 64.dp.roundToPx() else 0 }
            val fits =
                counts.isNotEmpty() && label.length <= 1000 &&
                    (counts + label).sumOf { measurer.measure(it, style, softWrap = false).size.width } +
                    with(LocalDensity.current) { 7.dp.roundToPx() } * counts.size <= lineRoom
            val lines =
                if (status == PullStatus.Behind) {
                    val short = summary.copy(base = "…").label()
                    measurer.measure(short, style, constraints = constraints).lineCount
                } else {
                    Int.MAX_VALUE
                }
            Row(horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                Text(
                    label,
                    color = tone ?: ZerosColors.fg1,
                    style = style,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = lines,
                )
                if (fits && plus != null) Text(plus, color = ZerosColors.greenText, style = style)
                if (fits && minus != null) Text(minus, color = ZerosColors.redText, style = style)
            }
        }
    }
}

internal fun shortCount(lines: Int): String =
    if (lines < 10_000) {
        NumberFormat.getIntegerInstance(Locale.US).format(lines)
    } else {
        lines
            .toBigDecimal()
            .movePointLeft(
                3,
            ).setScale(1, java.math.RoundingMode.HALF_UP)
            .stripTrailingZeros()
            .toPlainString() +
            "k"
    }

@Composable
private fun ReviewSummary.label(): String {
    val count = files
    if (count != null) return pluralStringResource(R.plurals.workspace_changes_files, count, count)
    val word =
        when (status) {
            PullStatus.Conflicts -> R.string.status_conflicts
            PullStatus.Failed -> R.string.session_checks_failed
            PullStatus.CannotMerge -> R.string.status_unstable
            PullStatus.Ready -> R.string.workspace_pull_ready
            PullStatus.Draft -> R.string.workspace_pull_draft
            PullStatus.Queued -> R.string.status_queue
            PullStatus.Automatic -> R.string.status_auto
            PullStatus.Approval -> R.string.status_approval
            PullStatus.Running -> R.string.session_checks_running
            PullStatus.Review -> R.string.status_review
            PullStatus.Behind -> R.string.status_behind
            PullStatus.Blocked -> R.string.status_blocked
            PullStatus.Open -> R.string.chat_text_open_picture
            PullStatus.Merged -> R.string.workspace_pull_merged
            PullStatus.Closed -> R.string.workspace_pull_closed
            null -> return stringResource(R.string.session_review_number, checkNotNull(number))
        }
    val label =
        if (status ==
            PullStatus.Behind
        ) {
            stringResource(word, base.orEmpty().withShortWords())
        } else {
            stringResource(word)
        }
    return stringResource(R.string.session_review_status, checkNotNull(number), label)
}
