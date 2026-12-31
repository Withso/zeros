package build.zeros.session.workspace

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.rooms.SetupRun
import build.zeros.core.rooms.SetupState
import build.zeros.design.ZerosButtonLook
import build.zeros.design.ZerosCard
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType
import build.zeros.session.R
import java.time.Clock

/**
 * The setup above the message field: one line while it runs, a card once it failed, and nothing otherwise. The [modifier]
 * is the card's own, so its space goes away with the card.
 */
@Composable
public fun SetupCard(
    state: SetupState,
    /** Opens what it prints. */
    onShow: () -> Unit,
    /** Tries the failed run again. */
    onRepair: (() -> Unit)?,
    modifier: Modifier = Modifier,
    clock: Clock = Clock.systemDefaultZone(),
    /** What it may take of the screen. */
    place: Modifier = Modifier,
    content: (@Composable () -> Unit)? = null,
) {
    // While the card goes away, it stays as it was.
    var last by remember { mutableStateOf(state) }
    if (state.needsCard) last = state
    AnimatedVisibility(
        visible = state.needsCard,
        modifier = place.wholeOrNotAtAll(),
        enter = fadeIn() + expandVertically(),
        exit = fadeOut() + shrinkVertically(),
    ) {
        ZerosCard(modifier, padding = 0.dp) { SetupLine(last, clock, onShow, onRepair, content) }
    }
}

@Composable
internal fun RepositorySetups(
    states: List<SetupState>,
    onShow: (String?) -> Unit,
    onRepair: (String?) -> (() -> Unit)?,
    modifier: Modifier,
    content: (@Composable () -> Unit)? = null,
) {
    if (states.isEmpty()) return
    ZerosCard(modifier.padding(bottom = 6.dp), padding = 0.dp) {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            for (state in states) {
                val name = state.run?.repository
                key(name) {
                    SetupLine(
                        state,
                        Clock.systemDefaultZone(),
                        { onShow(name) },
                        onRepair(name),
                        content.takeIf {
                            state ==
                                states.firstOrNull { it.run?.state != SetupRun.State.Running }
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun SetupLine(
    state: SetupState,
    clock: Clock,
    onShow: () -> Unit,
    onRepair: (() -> Unit)?,
    content: (@Composable () -> Unit)?,
) {
    val run = state.run ?: return
    val mayAct = state.rights?.mayWrite == true
    if (run.state == SetupRun.State.Running) {
        RunningLine(run, state.command, clock, onShow.takeIf { mayAct })
    } else {
        FailedCard(state, run, clock, mayAct, onShow, onRepair, content)
    }
}

/**
 * With large letters or a keyboard, what the agent asks can need the whole screen together with the message field. The
 * details of the workspace tell of the setup too, so the card then waits instead of covering the field.
 */
private fun Modifier.wholeOrNotAtAll(): Modifier =
    layout { card, room ->
        val placeable = card.measure(room.copy(maxHeight = Constraints.Infinity))
        if (placeable.height > room.maxHeight) {
            layout(room.minWidth, room.minHeight) {}
        } else {
            layout(placeable.width, placeable.height) { placeable.place(0, 0) }
        }
    }

@Composable
private fun RunningLine(
    run: SetupRun,
    command: String?,
    clock: Clock,
    onShow: (() -> Unit)?,
) {
    val label = run.action(stringResource(R.string.workspace_setup_show_output))
    Row(
        Modifier
            .fillMaxWidth()
            .then(
                if (onShow == null) {
                    Modifier.semantics(mergeDescendants = true) {}
                } else {
                    Modifier.clickable(onClickLabel = label, role = Role.Button, onClick = onShow)
                },
            ).heightIn(min = 46.dp)
            .padding(start = 15.dp, end = 5.dp),
        Arrangement.spacedBy(12.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.width(18.dp), Alignment.Center) { ZerosLoader(size = 16.dp) }
        if (isLargeType()) {
            Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
                Text(stringResource(run.state.title), color = ZerosColors.fg1, style = CardTitle)
                SetupNote(run, command, clock, ZerosColors.fg3, CardNote)
            }
        } else {
            Row(Modifier.weight(1f), Arrangement.spacedBy(6.dp)) {
                val onLine = Modifier.alignByBaseline()
                Text(stringResource(run.state.title), onLine, ZerosColors.fg1, maxLines = 1, style = CardTitle)
                Box(onLine.weight(1f)) { SetupNote(run, command, clock, ZerosColors.fg3, CardNote) }
            }
        }
        Box(Modifier.width(36.dp), Alignment.Center) {
            if (onShow != null) {
                Icon(painterResource(R.drawable.ic_workspace_before), null, Modifier.size(16.dp), ZerosColors.fg3)
            }
        }
    }
}

@Composable
private fun FailedCard(
    state: SetupState,
    run: SetupRun,
    clock: Clock,
    mayAct: Boolean,
    onShow: () -> Unit,
    onRepair: (() -> Unit)?,
    content: (@Composable () -> Unit)?,
) {
    val words: @Composable (Modifier) -> Unit = { modifier ->
        Column(modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }) {
            val failure =
                when (state.retry) {
                    SetupState.Retry.Asleep -> R.string.workspace_setup_not_awake
                    SetupState.Retry.Failed -> R.string.workspace_setup_retry_failed
                    else -> state.repairFailure
                }
            val compact =
                mayAct && run.repository == null && run.state == SetupRun.State.Failed &&
                    run.reason == null && content == null && failure == null
            val detail = if (compact) run.caption(state.command, clock) else null
            OneLine(
                stringResource(run.state.title),
                Modifier.semantics { if (detail != null) stateDescription = detail },
                ZerosColors.redText,
                FailedTitle,
            )
            if (content != null) {
                content()
            } else if (failure != null) {
                SetupCaption(run, stringResource(failure), ZerosColors.fg3, CardNote)
            } else if (!compact) {
                SetupNote(run, state.command, clock, ZerosColors.fg3, CardNote)
            }
        }
    }
    val buttons: @Composable () -> Unit = {
        ZerosSmallButton(
            stringResource(R.string.above_trouble_show),
            onShow,
            // Google makes every button at least 58 wide, which is more than a short word needs.
            Modifier.widthIn(min = 48.dp).setupAction(run, stringResource(R.string.above_trouble_show)),
            ZerosButtonLook.Plain,
        )
        if (onRepair != null) {
            ZerosSmallButton(
                stringResource(R.string.chat_try_again),
                onRepair,
                Modifier.setupAction(run, stringResource(R.string.chat_try_again)),
                busy = state.retry == SetupState.Retry.Starting || state.repair == SetupState.Repair.Sending,
            )
        }
    }
    if (isLargeType()) {
        Column(Modifier.padding(17.dp, 12.dp), Arrangement.spacedBy(12.dp)) {
            words(Modifier.fillMaxWidth())
            if (mayAct) Row(Modifier.align(Alignment.End), Arrangement.spacedBy(8.dp)) { buttons() }
        }
    } else {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 58.dp).padding(start = 17.dp, end = 11.dp),
            Arrangement.spacedBy(8.dp),
            Alignment.CenterVertically,
        ) {
            words(Modifier.weight(1f).padding(vertical = 8.dp))
            if (mayAct) buttons()
        }
    }
}

private val CardTitle = ZerosType.text.copy(lineHeight = 21.sp)
private val FailedTitle = CardTitle.copy(fontWeight = FontWeight.Medium)
private val CardNote = ZerosType.note.copy(fontSize = 13.5.sp)
