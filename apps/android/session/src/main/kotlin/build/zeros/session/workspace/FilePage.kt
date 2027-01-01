package build.zeros.session.workspace

import androidx.annotation.DrawableRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import build.zeros.core.CloudFailure
import build.zeros.core.changes.ChangedFile
import build.zeros.core.changes.FileContent
import build.zeros.core.changes.OpenFile
import build.zeros.core.changes.Wakefulness
import build.zeros.design.ZerosColors
import build.zeros.design.withShortWords
import build.zeros.session.R

/** What changed in one file, with the way to the files above and below it in the list. */
@Composable
internal fun FilePage(
    file: OpenFile,
    wakefulness: Wakefulness,
    textSize: FileTextSize,
    reading: ChangesReading,
    onFile: (ChangedFile) -> Unit,
    onStart: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val position = file.position?.let { stringResource(R.string.chat_number_of, it, file.count) }
    androidx.compose.foundation.layout.Column(modifier.fillMaxSize()) {
        StatusTitle(
            title = file.file.name,
            onBack = onBack,
            note =
                noteWith(position.orEmpty(), changedLines(file.file.additions, file.file.deletions))
                    .takeIf { it.isNotEmpty() },
            content = {
                FileArrows(file.before, file.next, onFile)
            },
        )
        // Every file starts at its top.
        key(file.file.path) {
            FileBody(
                content = file.content,
                failure = file.failure,
                wakefulness = wakefulness,
                textSize = textSize,
                reading = reading,
                onStart = onStart,
                oldPath = file.file.oldPath?.takeIf { it != file.file.path },
            )
        }
    }
}

@Composable
internal fun <T : Any> FileArrows(
    before: T?,
    next: T?,
    onFile: (T) -> Unit,
) {
    Arrow(R.drawable.ic_workspace_before, stringResource(R.string.workspace_file_before), before, onFile)
    Arrow(R.drawable.ic_workspace_next, stringResource(R.string.workspace_file_next), next, onFile)
}

/** An arrow at the end of the list stays where it is and does nothing. */
@Composable
private fun <T : Any> Arrow(
    @DrawableRes icon: Int,
    label: String,
    file: T?,
    onFile: (T) -> Unit,
) {
    Box(
        Modifier
            .size(44.dp, 48.dp)
            .clip(CircleShape)
            .clickable(enabled = file != null, role = Role.Button) { if (file != null) onFile(file) }
            .semantics { contentDescription = label },
        Alignment.Center,
    ) {
        Icon(painterResource(icon), null, Modifier.size(20.dp), if (file == null) ZerosColors.bg5 else ZerosColors.fg1)
    }
}

@Composable
private fun FileBody(
    content: FileContent?,
    failure: CloudFailure?,
    wakefulness: Wakefulness,
    textSize: FileTextSize,
    reading: ChangesReading,
    onStart: () -> Unit,
    oldPath: String? = null,
) {
    val isTryingAgain = reading.place == ChangesReading.Place.Button
    when {
        content is FileContent.Lines && content.rows.isNotEmpty() -> {
            HorizontalDivider(thickness = 1.dp, color = ZerosColors.border1)
            FileLines(content, oldPath, textSize)
        }

        content != null -> {
            PageQuiet(content.words)
        }

        wakefulness != Wakefulness.Awake -> {
            WorkspaceAsleep(wakefulness, R.string.workspace_file_refused, onStart)
        }

        failure != null || isTryingAgain -> {
            PageQuiet(
                text = stringResource(R.string.workspace_file_failed),
                action = stringResource(R.string.chat_try_again),
                busy = isTryingAgain,
            ) { reading.start(ChangesReading.Place.Button) }
        }

        else -> {
            PageLoader(stringResource(R.string.chat_text_file_loading))
        }
    }
}

/** Why there are no lines. */
private val FileContent.words: String
    @Composable
    get() =
        when (this) {
            is FileContent.Lines -> {
                stringResource(R.string.workspace_file_empty)
            }

            FileContent.Binary -> {
                stringResource(R.string.workspace_file_binary)
            }

            is FileContent.TooLarge -> {
                bytes?.let { stringResource(R.string.workspace_file_too_large_size, it / BYTES_OF_A_MEGABYTE) }
                    ?: stringResource(R.string.workspace_file_too_large)
            }

            is FileContent.SameText -> {
                oldPath?.let { stringResource(R.string.workspace_file_renamed, it.withShortWords()) }
                    ?: stringResource(R.string.workspace_file_same_text)
            }

            FileContent.Gone -> {
                stringResource(R.string.workspace_file_gone)
            }

            FileContent.Refused -> {
                stringResource(R.string.workspace_file_refused)
            }
        }

private const val BYTES_OF_A_MEGABYTE = 1_000_000.0
