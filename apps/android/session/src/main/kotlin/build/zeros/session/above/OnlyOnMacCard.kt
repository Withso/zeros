package build.zeros.session.above

import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import build.zeros.core.asks.OnlyOnMac
import build.zeros.core.asks.Unknown
import build.zeros.core.asks.WaitingAsk
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** What this phone can't answer, or what this version of the app doesn't know. It only says where to answer. */
@Composable
public fun OnlyOnMacCard(
    waiting: WaitingAsk,
    /** How many wait with it. */
    count: Int,
    modifier: Modifier = Modifier,
) {
    val ask = waiting.ask
    val command = (ask as? OnlyOnMac)?.command
    val reason = (ask as? OnlyOnMac)?.reason
    val title =
        when (ask) {
            is OnlyOnMac -> ask.title()
            is Unknown -> ask.title()
            else -> return
        }
    AskCard(
        waiting = waiting,
        count = count,
        icon = R.drawable.ic_above_only_mac,
        title = title,
        modifier = modifier,
        note = stringResource(R.string.above_mac_note),
        noteColor = ZerosColors.fg2,
        isFlat = command == null && reason == null,
    ) {
        if (command != null) CodeBox("$ $command")
        if (reason != null) {
            Text(
                reason.withShortWords(),
                Modifier.padding(horizontal = 12.dp),
                ZerosColors.fg2,
                style = ZerosType.small,
            )
        }
    }
}

@Composable
internal fun Unknown.title(): String = title ?: stringResource(R.string.above_mac_unknown, agentName(agent))

@Composable
internal fun OnlyOnMac.title(): String {
    val workspace = workspace
    val computer = computer
    return when {
        workspace != null -> stringResource(R.string.above_mac_command_workspace, workspace)
        computer != null -> stringResource(R.string.above_mac_command, computer)
        else -> stringResource(R.string.above_mac_command_here)
    }
}
