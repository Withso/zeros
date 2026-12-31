package build.zeros.session.above

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import build.zeros.design.ZerosColors
import build.zeros.session.R
import build.zeros.session.chat.LineArrow
import build.zeros.session.chat.LineWords
import build.zeros.session.chat.PressedLine

@Composable
public fun DecidedPlanCard(
    isApproved: Boolean,
    onOpen: () -> Unit,
) {
    PressedLine(onOpen, stringResource(R.string.above_plan_open)) {
        LineWords(
            stringResource(if (isApproved) R.string.chat_plan_approved else R.string.above_plan_rejected),
            ZerosColors.fg3,
        )
        LineArrow()
    }
}
