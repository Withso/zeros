package build.zeros.composer.above

import androidx.compose.runtime.Composable
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.res.stringResource
import build.zeros.composer.R
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.WorkspaceSleep

/** All the places that offer Start in this chat share one pending request. */
public val LocalWorkspaceSleep: ProvidableCompositionLocal<WorkspaceSleep?> =
    staticCompositionLocalOf<WorkspaceSleep?> { null }

@Composable
public fun sleepingWorkspace(): WorkspaceSleep? {
    val sleep = LocalWorkspaceSleep.current ?: return null
    return when (sleep.state.collectAsState().value) {
        Wakefulness.Awake, Wakefulness.Closed -> null
        else -> sleep
    }
}

@Composable
public fun SleepingLine(sleep: WorkspaceSleep) {
    when (sleep.state.collectAsState().value) {
        Wakefulness.Asleep -> {
            Line(
                stringResource(R.string.composer_list_asleep),
                stringResource(R.string.composer_list_start),
                sleep::start,
            )
        }

        Wakefulness.Failed -> {
            Line(
                stringResource(R.string.composer_start_failed),
                stringResource(R.string.composer_try_again),
                sleep::start,
            )
        }

        Wakefulness.Starting -> {
            Line(stringResource(R.string.composer_starting))
        }

        else -> {
            return
        }
    }
}
