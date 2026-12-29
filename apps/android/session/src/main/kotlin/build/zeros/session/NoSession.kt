package build.zeros.session

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.WorkspaceRooms
import build.zeros.design.ZerosQuiet
import build.zeros.session.chat.ChatSkeleton
import kotlinx.coroutines.launch

/** In place of a session while the workspace has none to show: it is still being read, or can't be. */
@Composable
internal fun NoSession(
    rooms: WorkspaceRooms,
    sessions: RoomsState,
    isOffline: Boolean,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var isTrying by remember { mutableStateOf(false) }
    when {
        sessions.isGone -> {
            ZerosQuiet(
                stringResource(R.string.session_no_workspace),
                action = stringResource(R.string.chat_to_home),
                onAction = onBack,
            )
        }

        sessions.isMissed -> {
            ZerosQuiet(
                stringResource(if (isOffline) R.string.chat_offline else R.string.chat_missed),
                action = stringResource(R.string.chat_try_again),
                busy = isTrying,
                onAction = {
                    scope.launch {
                        isTrying = true
                        rooms.refresh()
                        isTrying = false
                    }
                },
            )
        }

        // Someone else's workspace in which nobody has asked anything. Else the list looks for the one to show.
        sessions.open?.isEmpty() == true && sessions.closed.isEmpty() -> {
            ZerosQuiet(stringResource(R.string.chat_empty))
        }

        else -> {
            ChatSkeleton()
        }
    }
}
