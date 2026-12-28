package build.zeros.session.workspace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.dp
import build.zeros.core.pulls.CheckLog
import build.zeros.core.pulls.CheckLogLine
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/**
 * Why a check failed, from below over the page. It is only as high as it has to be, because the end of the log is what
 * counts, and that has to be in sight without pulling.
 */
@Composable
internal fun CheckLogSheet(
    /** Null while it is closed. */
    check: PullRequestCheck?,
    read: suspend (PullRequestCheck) -> CheckLog,
    onOpen: (String) -> Unit,
    onClose: () -> Unit,
) {
    ZerosSmallSheet(check, { it.name.withShortWords() }, onClose) { shown ->
        var log by remember(shown) { mutableStateOf<CheckLog?>(null) }
        var tries by remember(shown) { mutableIntStateOf(0) }
        LaunchedEffect(shown, tries) {
            log = null
            if (shown.hasLog) log = read(shown)
        }
        Column(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 12.dp),
            Arrangement.spacedBy(12.dp),
        ) {
            val reason =
                shown.reason ?: stringResource(R.string.workspace_pull_check_failed).takeIf { shown.isOptional }
            reason?.let {
                val words = if (shown.isOptional) stringResource(R.string.workspace_pull_check_optional, it) else it
                Text(words.withShortWords(), color = ZerosColors.fg2, style = ZerosType.small)
            }
            if (shown.hasLog) Log(log, onTryAgain = { tries++ })
            shown.url?.let { url ->
                ZerosSmallButton(stringResource(R.string.workspace_open_on_github), { onOpen(url) })
            }
        }
    }
}

/** The last lines, from the end, where a failure is. [log] is null while it loads. */
@Composable
private fun ColumnScope.Log(
    log: CheckLog?,
    onTryAgain: () -> Unit,
) {
    when {
        log == null -> {
            val loading = stringResource(R.string.workspace_pull_log_loading)
            Box(Modifier.fillMaxWidth().heightIn(min = 120.dp), Alignment.Center) {
                ZerosLoader(Modifier.semantics { contentDescription = loading })
            }
        }

        log is CheckLog.Lines && log.lines.isNotEmpty() -> {
            val list = rememberLazyListState(initialFirstVisibleItemIndex = log.lines.lastIndex)
            val height = LocalWindowInfo.current.containerDpSize.height * MOST_HEIGHT
            LazyColumn(Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(max = height), list) {
                items(log.lines) { Text(it.text.withShortWords(), color = it.tone.color, style = LogText) }
            }
        }

        log is CheckLog.Lines -> {
            LogNote(stringResource(R.string.workspace_pull_log_empty))
        }

        log == CheckLog.TooLong -> {
            LogNote(stringResource(R.string.workspace_pull_log_too_long))
        }

        else -> {
            LogNote(stringResource(R.string.workspace_pull_log_missed))
            ZerosSmallButton(stringResource(R.string.chat_try_again), onTryAgain)
        }
    }
}

@Composable
private fun LogNote(text: String) {
    Text(text, color = ZerosColors.fg2, style = ZerosType.small)
}

private val CheckLogLine.Tone.color
    get() =
        when (this) {
            CheckLogLine.Tone.Plain -> ZerosColors.fg2
            CheckLogLine.Tone.Warning -> ZerosColors.yellowText
            CheckLogLine.Tone.Error -> ZerosColors.redText
        }

private const val MOST_HEIGHT = .45f
private val LogText = ZerosType.code.copy(textDirection = TextDirection.Ltr)
