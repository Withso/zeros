package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.dp
import build.zeros.core.pulls.CheckLog
import build.zeros.core.pulls.CheckLogLine
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

@Composable
internal fun CheckLogPanel(
    check: PullRequestCheck,
    actions: PullRequestActions,
) {
    val context = LocalContext.current
    var log by remember(check) { mutableStateOf<CheckLog?>(null) }
    var tries by remember(check) { mutableIntStateOf(0) }
    LaunchedEffect(check, tries) {
        log = null
        if (check.hasLog) log = actions.log(check)
    }
    Column(Modifier.fillMaxWidth().background(ZerosColors.bg1).padding(start = 16.dp, end = 8.dp, bottom = 12.dp)) {
        val lines = (log as? CheckLog.Lines)?.lines.orEmpty()
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (lines.isEmpty()) "" else pluralStringResource(R.plurals.status_log_lines, lines.size, lines.size),
                Modifier.weight(1f),
                ZerosColors.fg3,
                style = LogText,
            )
            check.url?.let { url ->
                ZerosIconButton(R.drawable.ic_workspace_browser, stringResource(R.string.workspace_open_on_github), {
                    actions.open(url)
                }, size = 19.dp)
            }
            if (lines.isNotEmpty()) {
                ZerosIconButton(
                    R.drawable.ic_chat_copy,
                    stringResource(R.string.chat_copy),
                    { copyText(context, lines.joinToString("\n") { it.text }) },
                    size = 17.dp,
                )
            }
        }
        if ((log as? CheckLog.Lines)?.truncated == true) LogNote(stringResource(R.string.status_log_partial))
        check.reason?.let {
            val words = if (check.isOptional) stringResource(R.string.workspace_pull_check_optional, it) else it
            LogNote(words.withShortWords())
        }
        if (check.hasLog) Log(log, check.outcome == CheckOutcome.Failed) { tries++ }
    }
}

@Composable
private fun Log(
    log: CheckLog?,
    failed: Boolean,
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
            val height = LocalWindowInfo.current.containerDpSize.height * MOST_HEIGHT
            // Keep the last failure visible even when a font change makes lines wrap again.
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = height), reverseLayout = failed) {
                items(if (failed) log.lines.asReversed() else log.lines) {
                    Text(it.text.withShortWords(), color = it.tone.color, style = LogText)
                }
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
            CheckLogLine.Tone.Plain -> ZerosColors.fg1
            CheckLogLine.Tone.Warning -> ZerosColors.yellowText
            CheckLogLine.Tone.Error -> ZerosColors.redText
        }

private const val MOST_HEIGHT = .31f
private val LogText = ZerosType.code.copy(textDirection = TextDirection.Ltr)
