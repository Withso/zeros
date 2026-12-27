package build.zeros.session.chat

import android.icu.text.MeasureFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.LongState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.design.ZerosColors
import kotlinx.coroutines.delay
import java.util.Locale

/** How long something has taken so far, or took if it ended. It counts by itself: nothing around it is drawn again. */
@Composable
internal fun ElapsedTime(
    since: Long,
    until: Long?,
    now: () -> Long,
    style: TextStyle,
    modifier: Modifier = Modifier,
    color: Color = ZerosColors.fg3,
) {
    val elapsed by rememberElapsed(since, until, now)
    val words = duration(elapsed) ?: return
    val locale = LocalConfiguration.current.locales[0]
    Text(
        words,
        modifier.semantics { contentDescription = spokenDuration(elapsed, locale) },
        color,
        softWrap = false,
        maxLines = 1,
        style = style,
    )
}

/** The milliseconds since [since]. They go on every full second until there is an [until]. */
@Composable
internal fun rememberElapsed(
    since: Long,
    until: Long?,
    now: () -> Long,
): LongState {
    val elapsed = remember(since, until) { mutableLongStateOf((until ?: now()) - since) }
    if (until == null) {
        val lifecycle = LocalLifecycleOwner.current.lifecycle
        LaunchedEffect(elapsed, now, lifecycle) {
            lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    elapsed.longValue = now() - since
                    delay(SECOND - elapsed.longValue.mod(SECOND))
                }
            }
        }
    }
    return elapsed
}

/** "1 minute, 4 seconds": a screen reader would spell "1m 04s". */
internal fun spokenDuration(
    milliseconds: Long,
    locale: Locale,
): String {
    val seconds = milliseconds / SECOND
    val parts =
        listOf(
            seconds / 3600 to MeasureUnit.HOUR,
            seconds / 60 % 60 to MeasureUnit.MINUTE,
            seconds % 60 to MeasureUnit.SECOND,
        ).filter { it.first > 0 }.take(2)
    return MeasureFormat
        .getInstance(locale, MeasureFormat.FormatWidth.WIDE)
        .formatMeasures(*parts.map { (count, unit) -> Measure(count, unit) }.toTypedArray())
}

private const val SECOND = 1_000L
