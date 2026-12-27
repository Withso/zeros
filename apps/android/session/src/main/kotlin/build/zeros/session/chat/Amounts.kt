package build.zeros.session.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.res.stringResource
import build.zeros.session.R

/** How long something took: "12s", "1m 02s", "1h 05m". Null for less than a second. */
@Composable
@ReadOnlyComposable
internal fun duration(milliseconds: Long): String? {
    val seconds = milliseconds / 1000
    return when {
        seconds <= 0 -> null
        seconds < 60 -> stringResource(R.string.chat_seconds, seconds)
        seconds < 3600 -> stringResource(R.string.chat_minutes, seconds / 60, seconds % 60)
        else -> stringResource(R.string.chat_hours, seconds / 3600, seconds / 60 % 60)
    }
}

@Composable
@ReadOnlyComposable
internal fun fileSize(bytes: Long): String =
    when {
        bytes < KILO -> stringResource(R.string.chat_size_bytes, bytes)
        bytes < KILO * KILO -> stringResource(R.string.chat_size_kilobytes, (bytes + KILO / 2) / KILO)
        else -> stringResource(R.string.chat_size_megabytes, bytes.toDouble() / (KILO * KILO))
    }

private const val KILO = 1024L
