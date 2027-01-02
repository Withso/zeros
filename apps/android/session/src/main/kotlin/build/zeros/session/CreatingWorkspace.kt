package build.zeros.session

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosType
import build.zeros.session.above.Pill
import build.zeros.session.chat.rememberElapsed
import build.zeros.session.chat.spokenDuration

/** In the middle of a session without messages while its workspace is being made, with the time since that began. */
@Composable
internal fun CreatingWorkspace(
    since: Long?,
    padding: PaddingValues,
    clock: () -> Long = System::currentTimeMillis,
) {
    val words = stringResource(R.string.session_creating)
    Box(Modifier.fillMaxSize().padding(padding).padding(horizontal = 24.dp), Alignment.Center) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
            ZerosLoader(size = 16.dp)
            if (since == null) {
                Text(words, color = ZerosColors.fg2, style = ZerosType.text)
            } else {
                Creating(words, since, clock)
            }
        }
    }
}

/** The same above the field of a session that is being made. */
@Composable
public fun CreatingPill(
    words: String,
    time: String,
) {
    Pill(onClick = null) {
        ZerosLoader(size = 15.dp, color = ZerosColors.fg1)
        Text(words, Modifier.weight(1f, fill = false), color = ZerosColors.fg1, style = ZerosType.text)
        Text(time, color = ZerosColors.fg3, style = ZerosType.text, softWrap = false)
    }
}

@Composable
private fun Creating(
    words: String,
    since: Long,
    clock: () -> Long,
) {
    val elapsed by rememberElapsed(since, until = null, clock)
    // The clock of a phone can be behind the server's.
    val seconds = elapsed.coerceAtLeast(0) / 1_000
    val locale = LocalConfiguration.current.locales[0]
    val spoken = if (seconds > 0) "$words ${spokenDuration(elapsed, locale)}" else words
    Text(
        text = words + " %d:%02d".format(locale, seconds / 60, seconds % 60),
        modifier = Modifier.semantics { contentDescription = spoken },
        color = ZerosColors.fg2,
        style = ZerosType.text.copy(fontFeatureSettings = "tnum"),
    )
}
