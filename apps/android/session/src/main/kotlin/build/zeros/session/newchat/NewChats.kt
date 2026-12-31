package build.zeros.session.newchat

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import build.zeros.composer.NewChatPage
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.home.Connection
import build.zeros.core.known
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.Room
import build.zeros.core.send.SendState
import build.zeros.core.transcripts.Handoff
import build.zeros.core.transcripts.continueChat
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import build.zeros.session.SessionField
import build.zeros.session.SessionFields
import build.zeros.session.agentId
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.OpenedChat
import build.zeros.session.workspace.WorkspaceDesk
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import java.util.UUID

internal val LocalNewChats = staticCompositionLocalOf<NewChats?> { null }

@Composable
internal fun rememberNewChats(
    desk: WorkspaceDesk,
    fields: SessionFields,
): NewChats {
    val route = rememberSaveable(desk.rooms.address) { mutableStateOf<Pair<String, String>?>(null) }
    return remember(desk, fields) { NewChats(desk, fields, route) }
}

internal class NewChats(
    private val desk: WorkspaceDesk,
    fields: SessionFields,
    route: MutableState<Pair<String, String>?>,
) {
    private val rooms = desk.rooms
    private val composers = fields.composers
    private var visit by route

    fun recover(
        chat: OpenedChat,
        choice: AgentChoice?,
        scope: CoroutineScope,
    ) {
        val room =
            rooms.state.value.current
                ?.takeIf { it.id == chat.id } ?: return
        scope.launch {
            val current =
                snapshotFlow { chat.shown }.first {
                    it != ChatContentState.Loading &&
                        !(it is ChatContentState.Messages && (it.isGettingNews || it.isLoadingOlder))
                }
            val messages = current as? ChatContentState.Messages
            val history =
                messages?.chat?.page?.continueChat(
                    room.title ?: "New chat",
                    choice?.copy(speed = null),
                    messages.hasOlder || messages.isMissingOlder,
                )
            val source = rooms.state.value.current
            if (source?.id != room.id) return@launch
            if (history == null) chat.say(R.string.chat_missed) else begin(history)
        }
    }

    fun start() = begin(null)

    fun begin(handoff: Handoff?) {
        val state = rooms.state.value
        val source = state.current ?: return
        if (!state.rights.canStart || desk.rights?.mayWrite != true || editing(source)) return
        val target = ChatAddress(rooms.address, UUID.randomUUID().toString())
        if (handoff != null) {
            composers.drafts.change(target) { it.copy(handoff = handoff) }
        } else {
            val recent =
                state.open.orEmpty().filter { it.last != null || it.agent != null }.maxByOrNull {
                    it.at
                        ?: java.time.Instant.MIN
                }
            val last = recent?.last ?: recent?.agentId?.let { AgentChoice(it, "", permissionMode = AgentChoice.FULL) }
            if (last != null) composers.inherit(target, last.copy(permissionMode = AgentChoice.FULL, speed = null))
        }
        desk.closeAll()
        visit = target.chatId to source.id
        rooms.start(target.chatId)
    }

    fun show(
        room: Room,
        message: String? = null,
    ) {
        val source = rooms.state.value.current
        if (source != null && room.id != source.id && room.isNew &&
            !composers.drafts[ChatAddress(rooms.address, room.id)].isEmpty
        ) {
            visit = room.id to source.id
        }
        desk.show(room, message)
    }

    fun editing(room: Room): Boolean = room.isNew && room.id == visit?.first && desk.sessions.rights.canStart

    @Composable
    fun showPage(
        room: Room,
        field: SessionField?,
        send: SendState,
    ): Boolean {
        if (!editing(room) || field == null) return false
        if (send.rows.isNotEmpty() || send.outgoing.isNotEmpty() || send.pendingChoice != null ||
            send.isPhoneFull || field.session.above.isNotSaved
        ) {
            SideEffect { visit = null }
            return false
        }
        val close = { close(room, field) }
        BackHandler(onBack = close)
        NewChatPage(stringResource(R.string.session_new_chat), field.composer, close) { Working(room) }
        return true
    }

    private fun close(
        room: Room,
        field: SessionField,
    ) {
        val previous = visit?.second ?: return
        val state = rooms.state.value
        if (state.current?.id != room.id) return
        visit = null
        if (field.composer.state.words.words.isBlank) composers.discardEmpty(field.composer)
        if (state.room(previous) != null) rooms.show(previous) else rooms.start()
    }

    @Composable
    private fun Working(room: Room) {
        if (desk.connection != Connection.Live || desk.workspace?.state?.known != WorkspaceState.Running) return
        val live by remember(rooms) { desk.home.currentAgents(rooms.address.workspaceId) }.collectAsState(emptyMap())
        val other =
            desk.sessions.open.orEmpty().firstOrNull {
                it.id != room.id && !it.isNew && !it.title.isNullOrBlank() && live[it.id] == LiveState.Working
            } ?: return
        Text(
            stringResource(R.string.chat_same_files, other.title.orEmpty().withShortWords()),
            Modifier.padding(12.dp),
            color = ZerosColors.fg2,
            textAlign = TextAlign.Center,
            style = ZerosType.text,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
