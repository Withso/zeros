package build.zeros.composer.above

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import build.zeros.composer.R
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.WorkspaceSleep
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType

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

/** [isAboveField]: the [WakeRow] right below has the button, so this only says what is the matter. */
@Composable
public fun SleepingLine(
    sleep: WorkspaceSleep,
    isAboveField: Boolean = false,
) {
    val state = sleep.state.collectAsState().value
    val hasOwnButton = !isAboveField || sleep.button.collectAsState().value == null
    val action =
        when {
            !hasOwnButton -> null
            sleep.hasRules -> R.string.composer_wake
            state == Wakefulness.Failed -> R.string.composer_try_again
            else -> R.string.composer_list_start
        }?.let { stringResource(it) }
    when (state) {
        Wakefulness.Asleep -> {
            Line(stringResource(R.string.composer_list_asleep), action, sleep::start)
        }

        Wakefulness.Failed -> {
            Line(stringResource(R.string.composer_start_failed), action, sleep::start)
        }

        Wakefulness.Starting -> {
            Line(stringResource(if (sleep.hasRules) R.string.composer_wake_waiting else R.string.composer_starting))
        }

        else -> {
            return
        }
    }
}

/**
 * Right above the message field: the button that wakes the workspace, that it wakes, and why it didn't. [state] is the
 * [WorkspaceSleep.button].
 */
@Composable
public fun WakeRow(
    state: Wakefulness,
    reason: String?,
    onWake: () -> Unit,
) {
    Column(
        // One height for the button and the words, so nothing moves from the tap until the workspace runs.
        Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        when (state) {
            Wakefulness.Starting -> {
                WakeWords(stringResource(R.string.composer_wake_waiting), ZerosColors.fg2)
            }

            Wakefulness.Failed, Wakefulness.Closed -> {
                WakeWords(reason ?: stringResource(R.string.composer_start_failed), ZerosColors.redText)
            }

            else -> {}
        }
        if (state == Wakefulness.Asleep || state == Wakefulness.Failed) {
            ZerosSmallButton(stringResource(R.string.composer_wake), onWake)
        }
    }
}

/** With large type a long reason scrolls, so the button and the message field stay in sight. */
@Composable
private fun WakeWords(
    words: String,
    color: Color,
) {
    Text(
        words,
        Modifier
            .padding(horizontal = 16.dp)
            .semantics { liveRegion = LiveRegionMode.Polite }
            .heightIn(max = 150.dp)
            .verticalScroll(rememberScrollState()),
        color,
        textAlign = TextAlign.Center,
        style = ZerosType.text,
    )
}

/** A tap anywhere in the message field uses it. What the app itself puts into the field, or its cursor, never does. */
internal fun Modifier.usesWorkspace(sleep: WorkspaceSleep?): Modifier {
    if (sleep == null) return this
    return pointerInput(sleep) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            if (waitForUpOrCancellation(PointerEventPass.Initial) != null) sleep.use()
        }
    }
}
