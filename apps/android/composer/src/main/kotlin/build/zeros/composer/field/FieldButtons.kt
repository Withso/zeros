package build.zeros.composer.field

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.AgentLook
import build.zeros.composer.AgentPage
import build.zeros.composer.ComposerState
import build.zeros.composer.Over
import build.zeros.composer.R
import build.zeros.composer.SendLook
import build.zeros.composer.StopLook
import build.zeros.core.composer.AgentNames
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.design.zerosMenuButton
import build.zeros.design.R as DesignR

@Composable
internal fun AgentControls(
    agent: AgentLook,
    state: ComposerState,
) {
    val plan = agent.choice?.isPlan == true
    BoxWithConstraints {
        val compact = plan && maxWidth < with(LocalDensity.current) { ZerosType.small.fontSize.toDp() * 9 }
        Row(verticalAlignment = Alignment.CenterVertically) {
            AgentButton(agent, state, compact, Modifier.weight(1f, fill = false))
            if (plan) PlanButton(state, compact)
        }
    }
}

@Composable
private fun AgentButton(
    agent: AgentLook,
    state: ComposerState,
    compact: Boolean,
    modifier: Modifier,
) {
    val name =
        agent.unavailable?.let { AgentNames.agent(it) }
            ?: agent.choice?.let { AgentNames.model(it, agent.offered.options) }
            ?: stringResource(R.string.composer_no_agent)
    ChoiceButton(
        text = name,
        compact = compact,
        label = stringResource(R.string.composer_agent_label),
        onClick = { state.over = if (agent.unavailable != null) Over.Agent(AgentPage.Agents) else Over.Agent() },
        modifier = modifier.zerosMenuButton(state.agentMenu),
        end = {
            if (agent.choice?.speed?.isOn == true || agent.isFast == true) {
                Icon(
                    painterResource(R.drawable.ic_composer_fast),
                    stringResource(R.string.composer_fast),
                    Modifier.size(13.dp),
                    ZerosColors.fg1,
                )
            }
        },
    )
}

@Composable
private fun PlanButton(
    state: ComposerState,
    compact: Boolean,
) {
    ChoiceButton(
        text = stringResource(R.string.composer_plan),
        compact = compact,
        label = stringResource(R.string.composer_mode_label),
        onClick = { state.over = Over.Mode },
        modifier = Modifier.zerosMenuButton(state.modeMenu),
        color = ZerosColors.fg1,
        start = {
            Icon(painterResource(R.drawable.ic_composer_plan), null, Modifier.size(15.dp), ZerosColors.fg1)
        },
    )
}

@Composable
private fun ChoiceButton(
    text: String,
    compact: Boolean,
    /** What a tap does, for a screen reader. */
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    color: Color = ZerosColors.fg2,
    start: @Composable () -> Unit = {},
    end: @Composable () -> Unit = {},
) {
    Row(
        modifier
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClickLabel = label, role = Role.DropdownList, onClick = onClick)
            .heightIn(min = 40.dp)
            .padding(horizontal = if (compact) 2.dp else 6.dp),
        Arrangement.spacedBy(if (compact) 2.dp else 5.dp),
        Alignment.CenterVertically,
    ) {
        if (!compact) start()
        Text(
            text,
            Modifier.weight(1f, fill = false),
            color,
            overflow = TextOverflow.Ellipsis,
            maxLines = 1,
            style = ZerosType.small,
        )
        end()
        if (!compact) {
            Icon(painterResource(DesignR.drawable.ic_chevron_down), null, Modifier.size(13.dp), ZerosColors.fg3)
        }
    }
}

@Composable
internal fun StopButton(
    look: StopLook,
    onStop: () -> Unit,
    modifier: Modifier,
) {
    val isStopping = look == StopLook.Stopping
    val label = stringResource(if (isStopping) R.string.composer_stopping else R.string.composer_stop)
    val content = @Composable {
        Circle(ZerosColors.bg4) {
            if (isStopping) {
                StopRing()
            } else {
                Box(Modifier.size(10.dp).background(ZerosColors.fg1, RoundedCornerShape(2.5.dp)))
            }
        }
    }
    if (isStopping) {
        Box(Modifier.size(48.dp).semantics { contentDescription = label }, Alignment.Center) { content() }
    } else {
        ZerosIconButton(label, onStop, modifier, content = content)
    }
}

/** Quieter than our loader, which already moves beside the title and in the chat. It stands without animations. */
@Composable
private fun StopRing() {
    val turn by rememberInfiniteTransition().animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(900, easing = LinearEasing)),
    )
    Canvas(Modifier.size(12.dp)) {
        val stroke = Stroke(1.7.dp.toPx(), cap = StrokeCap.Round)
        drawCircle(ZerosColors.border4, style = stroke)
        drawArc(ZerosColors.fg1, turn - 90f, sweepAngle = 90f, useCenter = false, style = stroke)
    }
}

/** Save while a message is changed that waits, and our loader while this one waits for its files. */
@Composable
internal fun SendButton(
    look: SendLook,
    isChanging: Boolean,
    onSend: () -> Unit,
) {
    val isOff = look == SendLook.Off
    val label =
        stringResource(
            when {
                look == SendLook.Waits -> R.string.composer_send_waits
                isChanging -> R.string.composer_save
                else -> R.string.composer_send
            },
        )
    ZerosIconButton(label, onSend, Modifier.width(44.dp), isEnabled = !isOff) {
        when {
            look == SendLook.Waits -> {
                Circle(ZerosColors.bg4) { ZerosLoader(size = 17.dp, color = ZerosColors.fg1) }
            }

            else -> {
                Circle(if (isOff) ZerosColors.selectedBg else ZerosColors.fg1) {
                    Icon(
                        painterResource(if (isChanging) DesignR.drawable.ic_check else R.drawable.ic_composer_send),
                        null,
                        Modifier.size(18.dp),
                        if (isOff) ZerosColors.bg5 else ZerosColors.primaryButtonFg,
                    )
                }
            }
        }
    }
}

@Composable
private fun Circle(
    color: Color,
    content: @Composable () -> Unit,
) {
    Box(Modifier.size(32.dp).background(color, CircleShape), Alignment.Center) { content() }
}
