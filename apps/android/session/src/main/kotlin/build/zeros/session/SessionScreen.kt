package build.zeros.session

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.home.Connection
import build.zeros.core.home.OrganizationHome
import build.zeros.core.known
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomsMark
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.SessionRights
import build.zeros.design.ZerosLoader
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch

/** One open workspace, with the session that needs the person, or else the one that was looked at last. */
@Composable
public fun SessionScreen(
    home: OrganizationHome,
    workspaceId: String,
    connection: Connection,
    onBack: () -> Unit,
) {
    val rooms = remember(home, workspaceId) { home.rooms.open(workspaceId) }
    val sessions by rooms.state.collectAsState()
    val workspace by remember(home, workspaceId) { home.workspace(workspaceId) }.collectAsState(initial = null)
    // Only what is really on screen counts as seen.
    LifecycleStartEffect(home, rooms) {
        home.show(workspaceId)
        rooms.appear()
        onStopOrDispose {
            rooms.leave()
            home.leave(workspaceId)
        }
    }
    val rights = remember(workspace) { workspace?.let { SessionRights.of(it, home.viewerId) } }
    val room = sessions.current
    if (rights?.mayWrite == true && room != null) StayConnected(home, workspaceId, room)

    val places = rememberSaveableStateHolder()
    SessionFrame(
        title = title(workspace, sessions),
        onBack = onBack,
        onSessions = null,
        onMore = null,
        isCovered = false,
    ) {
        if (room == null) {
            Box(Modifier.fillMaxSize(), Alignment.Center) { ZerosLoader() }
        } else {
            // Going back to a session shows it where it was left.
            places.SaveableStateProvider(room.id) { SessionContent(home, workspaceId, room) }
        }
    }
}

/** The messages of one session, as long as it is shown. */
@Composable
private fun SessionContent(
    home: OrganizationHome,
    workspaceId: String,
    room: Room,
) {
    // The server doesn't know a new one before its first message.
    if (room.isNew) return
    val chat = remember(home, workspaceId, room.id) { home.chats.open(workspaceId, room.id) }
    val state by chat.state.collectAsState()
    WhileStarted(chat) {
        launch { chat.stayCurrent() }
        val rooms = home.rooms.open(workspaceId)
        chat.state.mapNotNull { it.transcript }.collect { rooms.know(room.id, it) }
    }
    if (state.transcript == null) Box(Modifier.fillMaxSize(), Alignment.Center) { ZerosLoader() }
}

/** The connection to the workspace itself, which brings what its agent asks. */
@Composable
private fun StayConnected(
    home: OrganizationHome,
    workspaceId: String,
    room: Room,
) {
    val agent =
        when (val agent = room.agent) {
            is ServerValue.Known -> agent.value.wireName
            is ServerValue.Unknown -> agent.raw
            null -> null
        }
    WhileStarted(home, workspaceId, room.id, agent, room.isNew) {
        val link = home.links.open(workspaceId)
        if (agent == null || room.isNew) link.stayOpen() else link.stayOpen(room.id, agent)
    }
}

/** Runs [block] while the app is in front, from the start each time it comes back or one of [keys] changes. */
@Composable
internal fun WhileStarted(
    vararg keys: Any?,
    block: suspend CoroutineScope.() -> Unit,
) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, *keys) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED, block) }
}

@Composable
private fun title(
    workspace: Workspace?,
    sessions: RoomsState,
): SessionTitle {
    if (workspace == null) return SessionTitle("", "")
    val isAsleep = workspace.state.known == WorkspaceState.Stopped
    val session =
        if (isAsleep) {
            stringResource(R.string.session_asleep)
        } else {
            sessions.current?.let { it.title ?: stringResource(R.string.session_new_chat) }
        }
    return SessionTitle(
        name = workspace.displayName,
        place = listOfNotNull(workspace.repositoryName, session).joinToString(" · "),
        mark =
            when (sessions.mark) {
                RoomsMark.NeedsYou -> SessionMark.NeedsYou
                RoomsMark.Working -> SessionMark.Working
                null -> null
            },
    )
}
