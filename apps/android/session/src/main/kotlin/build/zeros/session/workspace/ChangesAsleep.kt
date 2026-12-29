package build.zeros.session.workspace

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.statusBars
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.WorkspaceSleep
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosQuiet
import build.zeros.session.R

/**
 * Stands where something is that only the computer of the workspace knows, until it is awake. It never starts by
 * itself. [closed] is for whoever can't start it.
 */
@Composable
public fun WorkspaceAsleep(
    wakefulness: Wakefulness,
    @StringRes closed: Int,
    onStart: () -> Unit,
    modifier: Modifier = Modifier,
    /** What stands above this on the page, below its name. */
    above: Dp = 0.dp,
) {
    val hasRules = LocalWorkspaceSleep.current?.hasRules == true
    val isComing = wakefulness == Wakefulness.Starting || wakefulness == Wakefulness.Awake
    val line =
        when (wakefulness) {
            Wakefulness.Asleep -> {
                R.string.workspace_asleep
            }

            Wakefulness.Awake, Wakefulness.Starting -> {
                if (hasRules) R.string.workspace_waiting else R.string.workspace_changes_starting_line
            }

            Wakefulness.Failed -> {
                R.string.workspace_changes_start_failed
            }

            Wakefulness.Closed -> {
                closed
            }
        }
    val action =
        when {
            wakefulness == Wakefulness.Closed -> null
            hasRules -> R.string.workspace_wake
            wakefulness == Wakefulness.Failed -> R.string.chat_try_again
            else -> R.string.workspace_start
        }
    val reason = if (wakefulness == Wakefulness.Asleep || wakefulness == Wakefulness.Failed) startFailure() else null
    PageQuiet(
        text = reason ?: stringResource(line),
        modifier = modifier.semantics { liveRegion = LiveRegionMode.Polite },
        action = action?.let { stringResource(it) },
        busy = isComing,
        above = above,
        onAction = onStart,
    )
}

/**
 * Stands below the bar of a page whose file can't be read before the workspace is awake. That bar has to be as high as
 * the one of a [WorkspacePage].
 */
@Composable
public fun WorkspaceAsleepPage(
    sleep: WorkspaceSleep,
    modifier: Modifier = Modifier,
) {
    val state by sleep.state.collectAsState()
    WorkspaceAsleep(state, R.string.workspace_file_refused, sleep::start, modifier)
}

/** One quiet line on a [WorkspacePage], at the height that it has on every screen. */
@Composable
internal fun PageQuiet(
    text: String,
    modifier: Modifier = Modifier,
    action: String? = null,
    busy: Boolean = false,
    above: Dp = 0.dp,
    onAction: () -> Unit = {},
) {
    val bars = WindowInsets.statusBars.asPaddingValues().calculateTopPadding() + 56.dp
    ZerosQuiet(text, modifier, action, busy, bars + above, onAction)
}

@Composable
internal fun PageLoader(
    label: String,
    modifier: Modifier = Modifier,
) {
    Box(modifier.fillMaxSize(), Alignment.Center) {
        ZerosLoader(
            Modifier.semantics {
                contentDescription = label
                liveRegion = LiveRegionMode.Polite
            },
        )
    }
}
