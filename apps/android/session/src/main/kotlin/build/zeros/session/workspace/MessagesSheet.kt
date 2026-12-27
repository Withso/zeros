package build.zeros.session.workspace

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.rooms.WrittenMessage
import build.zeros.core.rooms.WrittenMessages
import build.zeros.design.ZerosButtonLook
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosSmallButton
import build.zeros.design.ZerosSmallSheet
import build.zeros.design.ZerosType
import build.zeros.session.R
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Clock
import kotlin.time.Duration.Companion.milliseconds

/**
 * What the person asked in a session, to find the place again. It opens at the newest, and the older ones come while the
 * person scrolls up to them.
 */
@Composable
public fun YourMessagesSheet(
    /** Null while the sheet is closed. */
    written: WrittenMessages?,
    /** Shows this one in the session. The sheet closes first. */
    onMessage: (WrittenMessage) -> Unit,
    /** Brings the next older part of the session, as `Chat.loadOlder` does. */
    onLoadOlder: suspend () -> Unit,
    onClose: () -> Unit,
    clock: Clock = Clock.systemDefaultZone(),
) {
    ZerosSmallSheet(written, { getString(R.string.workspace_your_messages) }, onClose) { shown ->
        val messages = shown.messages.orEmpty()
        if (messages.isEmpty() && shown.isComplete) {
            Text(
                stringResource(R.string.workspace_messages_none),
                Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                ZerosColors.fg2,
                style = ZerosType.body,
            )
        } else {
            // From the end, so what comes in above moves nothing.
            LazyColumn(
                Modifier.padding(top = 3.dp).weight(1f, fill = false),
                contentPadding = PaddingValues(bottom = 6.dp),
                reverseLayout = true,
            ) {
                items(messages.asReversed(), key = { it.id }) { message ->
                    MessageRow(message, clock) {
                        onClose()
                        onMessage(message)
                    }
                }
                if (!shown.isComplete) item(key = OLDER) { Older(shown, onLoadOlder) }
            }
        }
    }
}

@Composable
private fun MessageRow(
    message: WrittenMessage,
    clock: Clock,
    onClick: () -> Unit,
) {
    WorkspaceRow(message.text.ifEmpty { message.carried() }, onClick = onClick) {
        val at = message.sentAt
        Text(
            if (isToday(at, clock)) timeOfDay(at, clock) else shortDay(at, clock),
            color = ZerosColors.fg3,
            maxLines = 1,
            style = Time,
        )
    }
}

/** "2 photos, 1 file", for a message without words. */
@Composable
@ReadOnlyComposable
private fun WrittenMessage.carried(): String {
    val withPhotos = photos.takeIf { it > 0 }?.let { pluralStringResource(R.plurals.workspace_messages_photos, it, it) }
    val withFiles = files.takeIf { it > 0 }?.let { pluralStringResource(R.plurals.workspace_messages_files, it, it) }
    if (withPhotos == null || withFiles == null) return withPhotos ?: withFiles.orEmpty()
    return stringResource(R.string.workspace_details_and, withPhotos, withFiles)
}

/** Loads for as long as it can be seen, or says why nothing comes. */
@Composable
private fun Older(
    written: WrittenMessages,
    onLoadOlder: suspend () -> Unit,
) {
    val load by rememberUpdatedState(onLoadOlder)
    val scope = rememberCoroutineScope()
    val hasFailed = written.failure != null
    LaunchedEffect(hasFailed) {
        // A part can hold nothing that the person wrote, and then the next one is needed at once.
        while (!hasFailed) {
            load()
            delay(PAUSE)
        }
    }
    if (hasFailed && !written.isLoadingOlder) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 16.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val isEmpty = written.messages.isNullOrEmpty()
            val words = if (isEmpty) R.string.workspace_messages_missed else R.string.workspace_messages_missed_older
            Text(
                stringResource(words),
                Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
                ZerosColors.fg2,
                style = ZerosType.small,
            )
            ZerosSmallButton(
                stringResource(R.string.chat_try_again),
                { scope.launch { load() } },
                look = ZerosButtonLook.Plain,
            )
        }
    } else {
        val loading = stringResource(R.string.chat_busy)
        Box(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).semantics { contentDescription = loading },
            Alignment.Center,
        ) { ZerosLoader() }
    }
}

private val Time = ZerosType.note.copy(fontSize = 13.5.sp)
private const val OLDER = "older"
private val PAUSE = 200.milliseconds
