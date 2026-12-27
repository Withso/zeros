package build.zeros.session.above

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.design.R as DesignR

/** A plan in the chat after the person said yes or no to it. A tap opens it again. */
@Composable
public fun DecidedPlanCard(
    /** The first heading of the plan. */
    title: String,
    isApproved: Boolean,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val label = stringResource(R.string.above_plan_open)
    val lines = if (isLargeType()) Int.MAX_VALUE else 1
    Row(
        modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, CardShape)
            .clickable(onClickLabel = label, role = Role.Button, onClick = onOpen)
            .heightIn(min = 56.dp)
            .padding(start = 15.dp, top = 6.dp, end = 13.dp, bottom = 6.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        val mark = if (isApproved) DesignR.drawable.ic_check else DesignR.drawable.ic_clear
        Icon(painterResource(mark), null, Modifier.size(17.dp), ZerosColors.fg2)
        Column(Modifier.weight(1f)) {
            Text(
                title.withShortWords(),
                color = ZerosColors.fg1,
                overflow = TextOverflow.Ellipsis,
                maxLines = lines,
                style = AboveType.line,
            )
            Text(
                stringResource(if (isApproved) R.string.chat_plan_approved else R.string.above_plan_rejected),
                color = ZerosColors.fg3,
                style = AboveType.note,
            )
        }
        Icon(painterResource(DesignR.drawable.ic_chevron_right), null, Modifier.size(16.dp), ZerosColors.fg3)
    }
}

private val CardShape = RoundedCornerShape(16.dp)
