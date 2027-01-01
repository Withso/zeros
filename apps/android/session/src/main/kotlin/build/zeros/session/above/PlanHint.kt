package build.zeros.session.above

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.composer.Composer
import build.zeros.core.composer.PlanLimits
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.R
import build.zeros.design.R as DesignR

@Composable
internal fun PlanHint(
    limit: PlanLimits.Limit,
    composer: Composer,
    active: Boolean,
) {
    if (active) LaunchedEffect(composer, limit.cycleId) { composer.showedHint(limit) }
    val shown = limit
    val label =
        when (shown.kind) {
            PlanLimits.Kind.FiveHours -> R.string.above_five_hour_hint
            PlanLimits.Kind.Week -> R.string.above_weekly_hint
            else -> return
        }
    val percent = checkNotNull(shown.percent).toBigDecimal().stripTrailingZeros().toPlainString()
    val text = stringResource(label, percent)
    Box(contentAlignment = Alignment.CenterEnd) {
        Pill(onClick = {
            composer.dismissHint()
            composer.showContext()
        }, trailingButton = true) {
            Text(text, Modifier.padding(end = 48.dp), color = ZerosColors.fg1, style = ZerosType.text)
        }
        PlainIconButton(
            DesignR.drawable.ic_clear,
            stringResource(R.string.chat_text_close),
            composer::dismissHint,
            width = 48.dp,
            height = 48.dp,
            size = 14.dp,
            color = ZerosColors.fg1,
        )
    }
}
