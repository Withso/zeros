package build.zeros.composer.over

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.composer.R
import build.zeros.composer.above.Line
import build.zeros.composer.above.SleepingLine
import build.zeros.composer.above.sleepingWorkspace
import build.zeros.core.composer.ChatTools
import build.zeros.core.composer.ConnectedTool
import build.zeros.design.SwitchPicture
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosSwitch
import build.zeros.design.ZerosType

/** What the agent of a chat may use besides the files, such as Linear. */
@Composable
public fun ToolsSheet(
    isOpen: Boolean,
    state: ChatTools.State,
    onSwitch: (ConnectedTool, Boolean) -> Unit,
    onTryAgain: () -> Unit,
    onClose: () -> Unit,
    /** Without it "Sign in again" only says what is wrong. */
    onSignIn: ((ConnectedTool) -> Unit)? = null,
) {
    ZerosSmallSheet(
        shown = state.takeIf { isOpen },
        title = { getString(R.string.composer_tools_title) },
        onClose = onClose,
    ) { shown ->
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(top = 3.dp)) {
            val tools = shown.tools.orEmpty()
            val sleep = sleepingWorkspace()
            if (sleep != null) {
                SleepingLine(sleep)
                for (tool in tools) ToolRow(tool.copy(canSwitch = false), onSwitch, null)
                return@Column
            }
            for (tool in tools) ToolRow(tool, onSwitch, onSignIn)
            when {
                shown.hasFailed -> {
                    Line(
                        stringResource(R.string.composer_tools_failed),
                        stringResource(R.string.composer_try_again),
                        onTryAgain,
                        end = 16.dp,
                    )
                }

                tools.isNotEmpty() -> {
                    Note(tools.any { it.canSwitch })
                }

                shown.waitsForAgent -> {
                    Line(stringResource(R.string.composer_tools_waiting))
                }

                shown.tools != null -> {
                    Line(stringResource(R.string.composer_tools_empty))
                }

                else -> {
                    Loading()
                }
            }
        }
    }
}

@Composable
private fun ToolRow(
    tool: ConnectedTool,
    onSwitch: (ConnectedTool, Boolean) -> Unit,
    onSignIn: ((ConnectedTool) -> Unit)?,
) {
    val signIn = onSignIn?.takeIf { tool.state == ConnectedTool.State.SignIn }
    when {
        // The row signs in, so the switch in it stands for itself.
        signIn != null -> {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val label = stringResource(R.string.composer_tools_sign_in)
                val clickable = Modifier.clickable(onClickLabel = label, role = Role.Button) { signIn(tool) }
                Row(Modifier.weight(1f).then(clickable).row(), Beside, Alignment.CenterVertically) { ToolText(tool) }
                if (tool.canSwitch) {
                    ZerosSwitch(
                        isOn = tool.isOn,
                        onChange = { onSwitch(tool, it) },
                        modifier = Modifier.padding(end = 16.dp).semantics { contentDescription = tool.name },
                    )
                }
            }
        }

        tool.canSwitch -> {
            Row(
                Modifier.toggleable(tool.isOn, role = Role.Switch) { onSwitch(tool, it) }.row(),
                Beside,
                Alignment.CenterVertically,
            ) {
                ToolText(tool)
                SwitchPicture(tool.isOn)
            }
        }

        else -> {
            Row(Modifier.semantics(mergeDescendants = true) {}.row(), Beside, Alignment.CenterVertically) {
                ToolText(tool)
            }
        }
    }
}

@Composable
private fun RowScope.ToolText(tool: ConnectedTool) {
    val isBrowser = tool.state == ConnectedTool.State.BuiltIn
    val icon = if (isBrowser) R.drawable.ic_composer_globe else R.drawable.ic_composer_tool
    Icon(painterResource(icon), null, Modifier.size(20.dp), ZerosColors.fg2)
    Column(Modifier.weight(1f)) {
        Text(tool.name, color = ZerosColors.fg1, style = ZerosType.body)
        tool.status()?.let { status ->
            val isWrong = tool.state == ConnectedTool.State.SignIn || tool.state == ConnectedTool.State.Failed
            Text(status, color = if (isWrong) ZerosColors.redText else ZerosColors.fg3, style = ZerosType.small)
        }
    }
}

@Composable
private fun ConnectedTool.status(): String? {
    val words =
        when (state) {
            ConnectedTool.State.Connected -> R.string.composer_tools_connected
            ConnectedTool.State.BuiltIn -> R.string.composer_tools_built_in
            ConnectedTool.State.Connecting -> R.string.composer_tools_connecting
            ConnectedTool.State.StartsLater -> R.string.composer_tools_later
            ConnectedTool.State.SignIn -> R.string.composer_tools_sign_in_again
            ConnectedTool.State.Failed -> R.string.composer_tools_unreachable
            ConnectedTool.State.NotVerified -> R.string.composer_tools_not_verified
            ConnectedTool.State.Off -> R.string.composer_tools_off
            ConnectedTool.State.OffForRepository -> R.string.composer_tools_off_repository
            ConnectedTool.State.Unknown -> null
        }
    val count = count.takeIf { state == ConnectedTool.State.Connected || words == null }
    return if (count != null) {
        pluralStringResource(R.plurals.composer_tools_count, count, count)
    } else {
        words?.let { stringResource(it) }
    }
}

@Composable
private fun Note(isForChat: Boolean) {
    Text(
        stringResource(if (isForChat) R.string.composer_tools_note else R.string.composer_tools_note_new),
        Modifier.padding(start = 16.dp, top = 12.dp, end = 16.dp, bottom = 6.dp),
        ZerosColors.fg3,
        style = ZerosType.small,
    )
}

@Composable
private fun Loading() {
    val label = stringResource(R.string.composer_list_loading)
    Column(Modifier.semantics(mergeDescendants = true) { contentDescription = label }) {
        for (width in listOf(72, 58, 84)) {
            Row(Modifier.row(), Beside, Alignment.CenterVertically) {
                Spacer(Modifier.size(20.dp).background(ZerosColors.border2, QuietShape))
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Spacer(Modifier.size(width.dp, 11.dp).background(ZerosColors.border2, QuietShape))
                    Spacer(Modifier.size(50.dp, 9.dp).background(ZerosColors.border1, QuietShape))
                }
            }
        }
    }
}

private fun Modifier.row() = fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 6.dp)

private val Beside = Arrangement.spacedBy(12.dp)
private val QuietShape = RoundedCornerShape(6.dp)
