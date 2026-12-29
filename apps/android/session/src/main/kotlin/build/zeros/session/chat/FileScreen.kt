package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosQuiet
import build.zeros.design.ZerosType
import build.zeros.session.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** What there is to show of a file. */
public sealed interface FileState {
    public data object Loading : FileState

    public data class Words(
        internal val text: String,
        /** In bytes. */
        internal val size: Long,
    ) : FileState

    /** Neither words nor a picture, so another app has to show it. */
    public data object Foreign : FileState

    public data object Unreadable : FileState

    public data object TooLarge : FileState

    /** Only the workspace has it, and it has to wake up first. */
    public data object Asleep : FileState
}

/** A file with text or code, with a number before each line. */
@Composable
public fun FileScreen(
    name: String,
    /** Where it lies, as "docs". Empty at the top of the repository. */
    folder: String,
    state: FileState,
    onShare: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    /** The one to begin with, from 1. With 0 it begins at the top. */
    line: Int = 0,
    /** What stands below the name while the workspace sleeps, as "zeros · Asleep". */
    asleep: String = folder,
    /** What [FileState.Asleep] shows below the bar. */
    content: @Composable () -> Unit,
) {
    val size = (state as? FileState.Words)?.let { fileSize(it.size) }
    val isAsleep = state == FileState.Asleep
    val details = if (isAsleep) asleep else listOfNotNull(folder.ifEmpty { null }, size).joinToString(" · ")
    Column(modifier.fillMaxSize().background(ZerosColors.bg1)) {
        PageBar(name, onBack, details = { if (details.isNotEmpty()) PageDetails(details) }) {
            if (state is FileState.Words) {
                val copying =
                    rememberCopying(stringResource(R.string.chat_copy)) { state.text }
                ZerosIconButton(copying.icon, copying.label, copying::start, size = 19.dp)
                ZerosIconButton(
                    R.drawable.ic_chat_share,
                    stringResource(R.string.chat_share),
                    onShare,
                    size = 19.dp,
                )
            }
        }
        if (!isAsleep) HorizontalDivider(thickness = 1.dp, color = ZerosColors.border1)
        when (state) {
            FileState.Loading, FileState.Foreign -> {
                PageLoader(stringResource(R.string.chat_text_file_loading))
            }

            is FileState.Words -> {
                FileLines(state.text, line)
            }

            FileState.Unreadable -> {
                ZerosQuiet(stringResource(R.string.chat_text_file_unreadable), above = pageTop)
            }

            FileState.TooLarge -> {
                ZerosQuiet(stringResource(R.string.chat_text_file_too_large), above = pageTop)
            }

            FileState.Asleep -> {
                content()
            }
        }
    }
}

@Composable
private fun FileLines(
    text: String,
    first: Int,
) {
    val rows =
        if (text.length <= SHORT_FILE) {
            remember(text) { FileRows(text) }
        } else {
            val prepared by key(text) {
                produceState<FileRows?>(null) {
                    value = withContext(Dispatchers.Default) { FileRows(text) }
                }
            }
            prepared ?: return PageLoader(stringResource(R.string.chat_text_file_loading))
        }
    val lines = rows.lines
    val digits = maxOf(3, lines.size.toString().length)
    val width = codeWidth(rows.columns + digits + NUMBER_GAP.length) + 24.dp
    val bottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    MovingPane(first = first - 1, contentPadding = PaddingValues(top = 12.dp, bottom = bottom + 12.dp)) {
        items(lines.size) { index ->
            Text(
                remember(lines, index) { numbered(index + 1, digits, lines[index]) },
                Modifier.widthIn(min = width).padding(horizontal = 12.dp).lineAt(index, ZerosType.code),
                ZerosColors.fg1,
                softWrap = false,
                style = ZerosType.code,
            )
        }
    }
}

private class FileRows(
    text: String,
) {
    val lines = text.removeSuffix("\n").withoutTabs().lines()
    val columns = widest(lines)
}

private fun numbered(
    number: Int,
    digits: Int,
    line: String,
): AnnotatedString =
    buildAnnotatedString {
        withStyle(SpanStyle(ZerosColors.fg3)) { append(number.toString().padStart(digits)) }
        append(NUMBER_GAP)
        append(line.upTo(LONGEST_DRAWN))
    }

/** Bound the work on the first frame, even for a file made entirely of tabs or line breaks. */
private const val SHORT_FILE = 8_192
private const val NUMBER_GAP = "   "
