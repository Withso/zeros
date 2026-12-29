package build.zeros.composer.over

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.R
import build.zeros.composer.above.Line
import build.zeros.core.composer.ContextUse
import build.zeros.core.composer.PlanLimits
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosType
import java.text.NumberFormat
import java.time.Clock

/** How full a chat is, and how much of the plan is left. */
public data class ContextLook(
    /** Null until the agent said it. */
    val use: ContextUse? = null,
    /** Null for an agent that can't make room when a person asks. */
    val compact: CompactLook? = null,
    /** Null without a current reading for this account. */
    val plan: PlanLimits? = null,
)

public enum class CompactLook {
    Ready,

    /** Not while the agent works. */
    Waits,
    Running,
    Failed,
}

@Composable
public fun ContextSheet(
    isOpen: Boolean,
    look: ContextLook,
    onCompact: () -> Unit,
    onClose: () -> Unit,
    /** Whose day and time the limits are told in. */
    clock: Clock = Clock.systemDefaultZone(),
) {
    ZerosSmallSheet(
        shown = look.takeIf { isOpen },
        title = { getString(R.string.composer_context_title) },
        onClose = onClose,
    ) { shown ->
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(top = 3.dp)) {
            when (val use = shown.use) {
                null -> Line(stringResource(R.string.composer_context_empty))
                else -> Meter(stringResource(R.string.composer_context_chat), use.words(), use.part)
            }
            shown.compact?.let { Compact(it, onCompact) }
            shown.plan?.let { Plan(it, clock) }
        }
    }
}

@Composable
private fun Compact(
    look: CompactLook,
    onCompact: () -> Unit,
) {
    if (look == CompactLook.Failed) {
        Line(
            stringResource(R.string.composer_context_failed),
            stringResource(R.string.composer_try_again),
            onCompact,
            end = 16.dp,
        )
    } else {
        ZerosSmallButton(
            text = stringResource(R.string.composer_context_compact),
            onClick = onCompact,
            // Its place for a finger is higher than the button.
            modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 2.dp).offset(y = (-2).dp),
            isEnabled = look != CompactLook.Waits,
            busy = look == CompactLook.Running,
        )
    }
}

@Composable
private fun Plan(
    plan: PlanLimits,
    clock: Clock,
) {
    HorizontalDivider(Modifier.padding(horizontal = 16.dp, vertical = 6.dp), 1.dp, ZerosColors.border2)
    Text(
        plan.plan,
        Modifier.padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 4.dp).semantics { heading() },
        ZerosColors.fg3,
        style = ZerosType.caption,
    )
    val context = LocalContext.current
    for (limit in plan.limits) {
        val server = Clock.offset(clock, java.time.Duration.ofMillis(limit.serverOffset))
        val back = limit.backAt?.let { context.backAgain(it, server) }
        Meter(stringResource(nameOf(limit.kind)), back, limit.used)
    }
    Spacer(Modifier.height(8.dp))
}

/** A bar with a name, and [words] at the end of its line. Without a [part] there is no bar. */
@Composable
private fun Meter(
    name: String,
    words: String?,
    part: Float?,
) {
    val progress =
        Modifier.semantics(mergeDescendants = true) {
            if (part != null) progressBarRangeInfo = ProgressBarRangeInfo(part, 0f..1f)
        }
    Column(
        progress.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
        Arrangement.spacedBy(8.dp),
    ) {
        // Big letters need two lines.
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(name, color = ZerosColors.fg1, style = ZerosType.text.copy(lineHeight = 22.sp))
            if (words != null) Text(words, color = ZerosColors.fg3, style = ZerosType.small.copy(lineHeight = 22.sp))
        }
        if (part != null) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(6.dp)
                    .clip(CircleShape)
                    .background(ZerosColors.border2),
            ) {
                Box(Modifier.fillMaxWidth(part).fillMaxHeight().background(colorOf(part), CircleShape))
            }
        }
    }
}

private fun colorOf(part: Float) =
    when {
        part >= FULL -> ZerosColors.redText
        part >= NEARLY_FULL -> ZerosColors.yellowText
        else -> ZerosColors.fg1
    }

@Composable
private fun ContextUse.words(): String {
    val numbers = NumberFormat.getIntegerInstance(LocalResources.current.configuration.locales[0])
    val used = numbers.format(used)
    return when (val size = size) {
        null -> stringResource(R.string.composer_context_used_only, used)
        else -> stringResource(R.string.composer_context_used, used, numbers.format(size))
    }
}

private fun nameOf(kind: PlanLimits.Kind) =
    when (kind) {
        PlanLimits.Kind.FiveHours -> R.string.composer_context_five_hours
        PlanLimits.Kind.Week -> R.string.composer_context_week
        PlanLimits.Kind.CursorModels -> R.string.composer_context_cursor_models
        PlanLimits.Kind.OtherModels -> R.string.composer_context_other_models
    }

private const val NEARLY_FULL = .8f
private const val FULL = .95f
