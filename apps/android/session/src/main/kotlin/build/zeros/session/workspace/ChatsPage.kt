package build.zeros.session.workspace

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.composer.UnsentDraft
import build.zeros.core.home.Connection
import build.zeros.core.home.RowAge
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomSearch
import build.zeros.core.rooms.RoomSearchState
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.RoomsState
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosLoader
import build.zeros.design.ZerosPill
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import java.time.ZonedDateTime

/** What [ChatsPage] does. It has to stay the same one while the page is there. */
public class ChatsActions(
    /** With the message to go to, for a chat that was found by one. */
    public val onOpen: (Room, messageId: String?) -> Unit,
    public val onNew: () -> Unit,
    /** Reads the list. */
    public val onRefresh: () -> Unit,
    /** Each time the words change, and without words when nothing is searched any more. */
    public val onSearch: (String) -> Unit,
    public val onSearchAgain: () -> Unit,
    /** Keeps the last line of a chat current until it is cancelled, for as long as its row is on screen. */
    public val follow: suspend (id: String) -> Unit,
)

/** Every chat of the workspace, the closed ones folded below, and a field that looks into all. */
@Composable
public fun ChatsPage(
    workspace: String,
    state: RoomsState,
    search: RoomSearchState,
    connection: Connection,
    now: ZonedDateTime,
    actions: ChatsActions,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    /** What the person has written and not sent, by the chat. */
    drafts: Map<String, UnsentDraft> = emptyMap(),
) {
    val query = rememberTextFieldState()
    val words = remember(query.text) { RoomSearch.words(query.text.toString()) }
    LaunchedEffect(actions) {
        actions.onRefresh()
        snapshotFlow { query.text.toString() }.collect(actions.onSearch)
    }
    DisposableEffect(actions) { onDispose { actions.onSearch("") } }
    WorkspacePage(
        title = stringResource(R.string.workspace_chats),
        onBack = onBack,
        modifier = modifier,
        note = AnnotatedString(workspace),
        buttons = {
            if (state.rights.canStart) {
                ZerosIconButton(
                    R.drawable.ic_workspace_add,
                    stringResource(R.string.session_new_chat),
                    actions.onNew,
                )
            }
        },
    ) {
        ChatsField(query, Modifier.padding(start = 12.dp, end = 12.dp, bottom = 6.dp))
        val notice = state.notice(connection)
        if (notice != null) {
            Box(Modifier.fillMaxWidth(), Alignment.Center) {
                val isMissed = notice == R.string.workspace_not_up_to_date
                ZerosPill(stringResource(notice), onClick = actions.onRefresh.takeIf { isMissed })
            }
        }
        Box(Modifier.weight(1f).imePadding()) {
            when {
                state.open == null -> {
                    NothingYet(state, connection, actions.onRefresh)
                }

                words.isNotEmpty() -> {
                    Found(words, state, search, connection, now, actions, drafts)
                }

                state.open.isNullOrEmpty() && state.closed.isEmpty() -> {
                    PageQuiet(
                        stringResource(R.string.workspace_chats_empty),
                        above = ABOVE,
                    )
                }

                else -> {
                    AllChats(state, now, actions, drafts)
                }
            }
        }
    }
}

/**
 * What the server didn't take, or else why the rows may not be right. Null for a list that is up to date, and without
 * one, which says it itself.
 */
private fun RoomsState.notice(connection: Connection): Int? {
    val refusal = refusal
    return when {
        open == null -> null
        refusal != null -> refusal.word
        connection == Connection.Offline -> R.string.workspace_offline
        connection == Connection.Reconnecting -> R.string.workspace_reconnecting
        isMissed -> R.string.workspace_not_up_to_date
        else -> null
    }
}

@Composable
private fun NothingYet(
    state: RoomsState,
    connection: Connection,
    onRetry: () -> Unit,
) {
    var isAsked by rememberSaveable { mutableStateOf(false) }
    if (state.failure == null) {
        val loading = stringResource(R.string.workspace_chats_loading)
        Box(Modifier.fillMaxSize(), Alignment.Center) {
            ZerosLoader(Modifier.semantics { contentDescription = loading })
        }
        return
    }
    val isOffline = connection == Connection.Offline
    PageQuiet(
        text = stringResource(if (isOffline) R.string.chat_offline else R.string.workspace_chats_missed),
        action = stringResource(R.string.chat_try_again),
        busy = isAsked && state.isLoading,
        above = ABOVE,
        onAction = {
            isAsked = true
            onRetry()
        },
    )
}

@Composable
private fun AllChats(
    state: RoomsState,
    now: ZonedDateTime,
    actions: ChatsActions,
    drafts: Map<String, UnsentDraft>,
) {
    val open =
        remember(state.open, drafts) {
            state.open.orEmpty().sortedWith(
                compareByDescending<Room> { it.isNew && it.id in drafts }
                    .thenByDescending { it.state == RoomState.Working }
                    .thenByDescending { it.at },
            )
        }
    var choice by rememberSaveable { mutableStateOf<Boolean?>(null) }
    val isUnfolded = choice ?: open.isEmpty()
    val list = rememberLazyListState()
    StayAtStart(list, open.map { it.id })
    LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(bottom = 28.dp)) {
        items(open, { it.id }) { ChatRow(it, state, now, actions, drafts[it.id]) }
        if (state.closed.isNotEmpty()) {
            item(CLOSED) { ClosedHeading(state.closed.size, isUnfolded) { choice = !isUnfolded } }
            if (isUnfolded) items(state.closed, { it.id }) { ChatRow(it, state, now, actions, drafts[it.id]) }
        }
    }
}

/** A list follows its first row, also when others come before it. At its start the newest one matters. */
@Composable
private fun StayAtStart(
    list: LazyListState,
    ids: List<String>,
) {
    DisposableEffect(list, ids) {
        val isAtStart = list.firstVisibleItemIndex == 0 && !list.isScrollInProgress
        if (isAtStart) list.requestScrollToItem(0, list.firstVisibleItemScrollOffset)
        onDispose {}
    }
}

@Composable
private fun ClosedHeading(
    count: Int,
    isUnfolded: Boolean,
    onFold: () -> Unit,
) {
    val spoken = pluralStringResource(R.plurals.workspace_chats_closed_count, count, count)
    WorkspaceHeading(
        text = stringResource(R.string.workspace_chats_closed),
        modifier =
            Modifier.clickable(onClick = onFold).clearAndSetSemantics {
                contentDescription = spoken
                heading()
                val fold = {
                    onFold()
                    true
                }
                onClick(action = fold)
                if (isUnfolded) collapse(action = fold) else expand(action = fold)
            },
        note = count.toString(),
    ) {
        val arrow = if (isUnfolded) R.drawable.ic_workspace_fold else R.drawable.ic_workspace_unfold
        Icon(painterResource(arrow), null, Modifier.size(15.dp), ZerosColors.fg3)
    }
}

@Composable
private fun ChatRow(
    room: Room,
    state: RoomsState,
    now: ZonedDateTime,
    actions: ChatsActions,
    draft: UnsentDraft?,
) {
    // Older servers need the last message even for a closed chat.
    LaunchedEffect(actions, room.id) { if (!room.isNew) actions.follow(room.id) }
    val isCurrent = room.id == state.current?.id
    val unsent = draft?.takeIf { room.isNew && !room.isClosed }
    val waiting = room.state == RoomState.NeedsYou && !room.isClosed
    ChatRow(
        room = room,
        title = unsent?.line()?.takeIf { it.isNotBlank() }?.withShortWords() ?: room.name(),
        line = if (waiting) room.line ?: stringResource(R.string.workspace_chats_needs_you) else null,
        age = if (unsent == null) room.age(now) else null,
        isCurrent = isCurrent,
        hasDraft = unsent != null || (draft != null && room.state == RoomState.Read && !room.isClosed && !isCurrent),
        onClick = { actions.onOpen(room, null) },
    )
}

@Composable
private fun ChatRow(
    room: Room,
    line: String?,
    age: RowAge?,
    isCurrent: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    hasDraft: Boolean = false,
    title: String = room.name(),
) {
    val state =
        listOfNotNull(
            R.string.workspace_chats_current.takeIf { isCurrent },
            R.string.workspace_chats_closed.takeIf { room.isClosed },
            room.state.word,
            R.string.workspace_chats_draft.takeIf { hasDraft },
        ).map { stringResource(it) }.joinToString()
    WorkspaceRow(
        text = title,
        modifier =
            modifier.semantics {
                if (isCurrent) selected = true
                if (state.isNotEmpty()) stateDescription = state
            },
        note = line?.withShortWords(),
        color = if (room.isClosed) ZerosColors.fg2 else ZerosColors.fg1,
        isChosen = isCurrent,
        onClick = onClick,
        start = {
            if (room.isClosed) {
                Icon(painterResource(R.drawable.ic_workspace_archive), null, Modifier.size(16.dp), ZerosColors.fg3)
            } else {
                ChatSign(room, hasDraft)
            }
        },
    ) {
        if (age != null) {
            val spoken = age.spoken()
            Text(
                age.brief(),
                Modifier.clearAndSetSemantics { text = AnnotatedString(spoken) },
                ZerosColors.fg3,
                maxLines = 1,
                style = Age,
            )
        }
    }
}

/** The chats with the words in their name, and then those with a message that has them. */
@Composable
private fun Found(
    words: String,
    state: RoomsState,
    search: RoomSearchState,
    connection: Connection,
    now: ZonedDateTime,
    actions: ChatsActions,
    drafts: Map<String, UnsentDraft>,
) {
    val isAnswered = search.words == words && !search.isSearching
    if (isAnswered && search.isEmpty && search.failure == null) {
        NothingFound(words)
        return
    }
    val list = rememberLazyListState()
    val focus = LocalFocusManager.current
    LaunchedEffect(list) {
        // Whoever scrolls wants to see more than what fits above the keyboard.
        snapshotFlow { list.isScrollInProgress }.collect { if (it) focus.clearFocus() }
    }
    // Another question starts at the first answer.
    DisposableEffect(words) {
        list.requestScrollToItem(0)
        onDispose {}
    }
    LazyColumn(Modifier.fillMaxSize(), list, PaddingValues(bottom = 28.dp)) {
        items(search.rooms, { it.id }) { ChatRow(it, state, now, actions, drafts[it.id]) }
        messages(state, search, connection, now, actions)
    }
}

private fun LazyListScope.messages(
    state: RoomsState,
    search: RoomSearchState,
    connection: Connection,
    now: ZonedDateTime,
    actions: ChatsActions,
) {
    if (search.hits.isEmpty() && !search.isSearching && search.failure == null) return
    item(MESSAGES) { WorkspaceHeading(stringResource(R.string.workspace_chats_messages)) }
    items(search.hits, { "$MESSAGES ${it.room.id}" }) { hit ->
        ChatRow(
            room = hit.room,
            line = hit.line,
            age = RowAge.short(hit.at, now.toInstant(), now.zone),
            isCurrent = hit.room.id == state.current?.id,
            onClick = { actions.onOpen(hit.room, hit.messageId) },
        )
    }
    if (search.failure != null) {
        item(FAILURE) { NotSearched(search, connection, actions.onSearchAgain) }
    } else if (search.isSearching && search.hits.isEmpty()) {
        item(LOADER) {
            val searching = stringResource(R.string.workspace_chats_searching)
            Box(Modifier.fillMaxWidth().heightIn(min = 56.dp), Alignment.Center) {
                ZerosLoader(Modifier.semantics { contentDescription = searching })
            }
        }
    }
}

/** The field for the search, with the room below it. */
private val ABOVE = 50.dp
private const val CLOSED = "closed"
private const val MESSAGES = "messages"
private const val FAILURE = "failure"
private const val LOADER = "loader"
private val Age = ZerosType.note.copy(fontSize = 13.5.sp)
