package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.core.rooms.DetailsState
import build.zeros.core.rooms.SetupOutput
import build.zeros.core.rooms.SetupRun
import build.zeros.core.rooms.SetupState
import build.zeros.design.ZerosButtonLook
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.session.chat.BoxTitle
import java.time.Clock

/** What a tap in the output of a setup does. */
public class SetupOutputActions(
    /** Asks the computer again at once. */
    public val onReadAgain: () -> Unit,
    /** Null where nothing can be sent. */
    public val onRepair: (() -> Unit)?,
    /** Wakes the workspace. Nothing else here does that. */
    public val onStart: () -> Unit,
    public val onHide: (() -> Unit)? = null,
)

/**
 * The last lines that a setup printed. While it is open, `Setup.followOutput` brings new ones, and the sheet stays at the
 * end of them until the person scrolls away from it. It is only as high as it has to be, so the end is in sight without
 * pulling.
 */
@Composable
public fun SetupOutputSheet(
    /** Null while the sheet is closed. Without a setup it can't be opened. */
    state: SetupState?,
    actions: SetupOutputActions,
    onClose: () -> Unit,
    clock: Clock = Clock.systemDefaultZone(),
) {
    ZerosSmallSheet(
        shown = state?.takeIf { it.run != null },
        title = { getString(checkNotNull(it.run).state.title) },
        onClose = onClose,
    ) { shown ->
        val run = checkNotNull(shown.run)
        val lines = shown.output?.lines.orEmpty()
        Column(
            Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp),
            Arrangement.spacedBy(8.dp),
        ) {
            Column {
                SetupNote(run, shown.command, clock, ZerosColors.fg3, ZerosType.small)
                // As above the output of an agent's step.
                BoxTitle(
                    title = stringResource(R.string.chat_box_output),
                    isError = false,
                    text = remember(lines) { lines.joinToString("\n").ifEmpty { null } },
                )
            }
            Box(
                Modifier
                    .weight(1f, fill = false)
                    .fillMaxWidth()
                    // The same height for every output, so the sheet doesn't grow with each line.
                    .height(LocalWindowInfo.current.containerDpSize.height * HEIGHT)
                    .clip(OutputShape)
                    .background(ZerosColors.bg2)
                    .border(1.dp, ZerosColors.border2, OutputShape),
                Alignment.Center,
            ) {
                if (lines.isEmpty()) NoLines(shown, run, actions) else Lines(checkNotNull(shown.output))
            }
            if (shown.output?.isCut == true) {
                Text(stringResource(R.string.workspace_setup_cut), color = ZerosColors.fg3, style = ZerosType.small)
            }
            if (shown.failure != null && lines.isNotEmpty()) ReadAgain(actions.onReadAgain)
            RepairButton(shown, run, actions, onClose)
        }
    }
}

@Composable
private fun Lines(output: SetupOutput) {
    val list = rememberLazyListState(output.lines.lastIndex)
    // Asked before the new lines are laid out, so it is about the ones that the person saw last.
    val wasAtEnd = remember(output) { Snapshot.withoutReadObservation { !list.canScrollForward } }
    LaunchedEffect(output) { if (wasAtEnd) list.scrollToItem(output.lines.lastIndex) }
    LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(12.dp, 10.dp)) {
        itemsIndexed(output.lines, key = { index, _ -> output.before + index }) { _, line ->
            Text(line.withShortWords(), color = ZerosColors.fg1, style = ZerosType.code)
        }
    }
}

/** Why there are no lines. */
@Composable
private fun NoLines(
    state: SetupState,
    run: SetupRun,
    actions: SetupOutputActions,
) {
    val isRunning = run.state == SetupRun.State.Running
    val start = stringResource(R.string.workspace_start).takeIf { state.rights?.mayStart == true }
    when {
        state.output != null -> {
            val words = if (isRunning) R.string.workspace_setup_nothing_yet else R.string.workspace_setup_nothing
            ZerosQuiet(stringResource(words))
        }

        state.isReadable && state.failure != null -> {
            ZerosQuiet(
                stringResource(R.string.workspace_setup_not_read),
                action = stringResource(R.string.chat_try_again),
                onAction = actions.onReadAgain,
            )
        }

        state.isReadable || state.workspace.isComing -> {
            val loading = stringResource(R.string.chat_busy)
            ZerosLoader(Modifier.semantics { contentDescription = loading })
        }

        state.workspace == DetailsState.Asleep || state.workspace == DetailsState.Stopping -> {
            ZerosQuiet(stringResource(R.string.workspace_asleep), action = start, onAction = actions.onStart)
        }

        else -> {
            ZerosQuiet(stringResource(R.string.workspace_setup_not_awake), action = start, onAction = actions.onStart)
        }
    }
}

private val DetailsState?.isComing: Boolean get() = this == DetailsState.Starting || this == DetailsState.SettingUp

/** The lines from before stay, with what is wrong below them. */
@Composable
private fun ReadAgain(onReadAgain: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            stringResource(R.string.workspace_setup_not_read),
            Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
            ZerosColors.fg2,
            style = ZerosType.small,
        )
        ZerosSmallButton(stringResource(R.string.chat_try_again), onReadAgain, look = ZerosButtonLook.Plain)
    }
}

/** Lets the agent of the session look at a setup that failed. */
@Composable
private fun RepairButton(
    state: SetupState,
    run: SetupRun,
    actions: SetupOutputActions,
    onClose: () -> Unit,
) {
    var isAsked by remember { mutableStateOf(false) }
    val close by rememberUpdatedState(onClose)
    LaunchedEffect(state.repair) {
        // The agent's answer stands in the session behind the sheet.
        if (isAsked && state.repair == SetupState.Repair.Given) close()
        isAsked = isAsked || state.repair == SetupState.Repair.Sending
    }
    val hasEnded = run.state == SetupRun.State.Failed || run.state == SetupRun.State.Interrupted
    val canRepair = hasEnded && state.repair != SetupState.Repair.Given && state.rights?.mayWrite == true
    val failure = state.repairFailure
    if (canRepair && failure != null) {
        Text(
            stringResource(failure),
            Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            ZerosColors.redText,
            style = ZerosType.small,
        )
    }
    val onRepair = actions.onRepair.takeIf { canRepair }
    val onHide = actions.onHide.takeIf { hasEnded && !state.isHidden }
    if (onRepair == null && onHide == null) return
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
        if (onHide != null) {
            val label = stringResource(R.string.workspace_setup_hide)
            ZerosSmallButton(label, onHide, Modifier.setupAction(run, label), look = ZerosButtonLook.Plain)
        }
        if (onRepair != null) {
            ZerosSmallButton(
                stringResource(R.string.workspace_let_agent_fix),
                onRepair,
                Modifier.setupAction(run, stringResource(R.string.workspace_let_agent_fix)),
                look = ZerosButtonLook.Main,
                busy = state.repair == SetupState.Repair.Sending,
            )
        }
    }
}

private val OutputShape = RoundedCornerShape(16.dp)
private const val HEIGHT = .45f
