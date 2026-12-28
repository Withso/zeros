package build.zeros.session.above

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import build.zeros.composer.Composer
import build.zeros.core.composer.PlanLimits
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.R
import build.zeros.design.R as DesignR

@Composable
internal fun PlanHint(
    limit: PlanLimits.Limit?,
    composer: Composer,
) {
    if (limit != null) LaunchedEffect(composer, limit.cycleId) { composer.showedHint(limit) }
    AbovePlace(limit) { shown ->
        val label =
            when (shown.kind) {
                PlanLimits.Kind.FiveHours -> R.string.above_five_hour_hint
                PlanLimits.Kind.Week -> R.string.above_weekly_hint
                else -> return@AbovePlace
            }
        val percent = checkNotNull(shown.percent).toBigDecimal().stripTrailingZeros().toPlainString()
        val text = stringResource(label, percent)
        CardSurface(shown.cycleId, Modifier, text) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 56.dp)
                    .clickable(role = Role.Button) {
                        composer.dismissHint()
                        composer.showContext()
                    }.padding(start = 17.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text,
                    Modifier.weight(1f).padding(top = 5.dp, bottom = 8.dp),
                    color = ZerosColors.fg2,
                    style = ZerosType.text,
                )
                PlainIconButton(
                    DesignR.drawable.ic_clear,
                    stringResource(R.string.chat_text_close),
                    composer::dismissHint,
                    modifier = Modifier.offset(x = 2.dp),
                    width = 48.dp,
                    height = 48.dp,
                    size = 18.dp,
                    color = ZerosColors.fg3,
                )
            }
        }
    }
}
