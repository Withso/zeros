package build.zeros.session

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import build.zeros.composer.Composer
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.composer.intake.DropArea
import build.zeros.composer.over.ToolsSheet
import build.zeros.composer.over.dropVeil
import build.zeros.core.CloudFailure
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.asks.Plan
import build.zeros.core.asks.ViewerAsk
import build.zeros.core.asks.viewerAsk
import build.zeros.core.changes.WorkspaceSleep
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Writer
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.ChatTools
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.Draft
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Pill
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.home.Connection
import build.zeros.core.home.OrganizationHome
import build.zeros.core.known
import build.zeros.core.rooms.DetailsLinks
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.RoomsMark
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.SessionRights
import build.zeros.core.rooms.WorkspaceRooms
import build.zeros.core.rooms.bookmark
import build.zeros.core.send.StopState
import build.zeros.core.send.named
import build.zeros.core.transcripts.sideChat
import build.zeros.core.trouble.Stopped
import build.zeros.core.trouble.TroubleFacts
import build.zeros.core.trouble.trouble
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Author
import build.zeros.core.turns.Said
import build.zeros.session.above.AboveMenuLayer
import build.zeros.session.above.abovePill
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatFacts
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatRequests
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.ChatWait
import build.zeros.session.chat.LocalChatWait
import build.zeros.session.chat.Opened
import build.zeros.session.chat.OpenedChat
import build.zeros.session.chat.noticeOf
import build.zeros.session.chat.rememberChatWait
import build.zeros.session.chat.rememberLiveChat
import build.zeros.session.newchat.LocalNewChats
import build.zeros.session.newchat.NewChats
import build.zeros.session.newchat.recovery
import build.zeros.session.newchat.rememberNewChats
import build.zeros.session.workspace.Over
import build.zeros.session.workspace.WorkspaceDesk
import build.zeros.session.workspace.WorkspaceDeskRequests
import build.zeros.session.workspace.rememberWorkspaceDesk
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch
import java.util.UUID

/** One open workspace, with the session that needs the person, or else the one that was looked at last. */
@Composable
public fun SessionScreen(
    home: OrganizationHome,
    workspaceId: String,
    connection: Connection,
    fields: SessionFields,
    /** Where the web pages of this build are. */
    host: String,
    onBack: () -> Unit,
) {
    var visits by rememberSaveable(home.organizationId, workspaceId) { mutableStateOf(listOf<Pair<String, String>>()) }
    var current by rememberSaveable(home.organizationId, workspaceId) { mutableStateOf(workspaceId) }
    val scope = rememberCoroutineScope()
    var pending by remember { mutableStateOf<Job?>(null) }
    val back: () -> Unit = {
        pending?.cancel()
        pending = null
        val previous = visits.lastOrNull()
        if (previous == null) {
            onBack()
        } else {
            if (previous.first !in home.ended.value) home.rooms.open(previous.first).returnTo(previous.second)
            current = previous.first
            visits = visits.dropLast(1)
        }
    }
    BackHandler(visits.isNotEmpty() || pending?.isActive == true, back)
    val kept = rememberSaveableStateHolder()
    key(current) {
        kept.SaveableStateProvider(current) {
            val sourceId = current
            val visitDraft: (ChatAddress) -> Unit = visit@{ destination ->
                val room =
                    home.rooms
                        .open(sourceId)
                        .state.value.current ?: return@visit
                val id = destination.workspace.workspaceId
                if (current != sourceId || id in home.ended.value ||
                    destination.workspace.organizationId != home.organizationId
                ) {
                    return@visit
                }
                val target = home.rooms.open(id)
                if (target.address != destination.workspace ||
                    target.state.value
                        .room(destination.chatId)
                        ?.isClosed != false
                ) {
                    return@visit
                }
                pending?.cancel()
                pending = null
                target.arriveAt(destination.chatId) {
                    if (current == sourceId && id !in home.ended.value &&
                        target.state.value.current
                            ?.id == destination.chatId
                    ) {
                        visits = visits + (sourceId to room.bookmark())
                        current = id
                    }
                }
            }
            WorkspaceSession(home, current, connection, fields, host, back, visitDraft) { from, tile, chat ->
                pending?.cancel()
                val source = current
                val original = home.rooms.open(source)
                val room = original.state.value.current ?: return@WorkspaceSession
                if (room.id != from) return@WorkspaceSession
                pending =
                    scope.launch {
                        val target = home.rooms.open(tile.workspaceId)
                        val available = tile.workspaceId !in home.ended.value && target.visit(tile.chatId)
                        pending = null
                        if (source != current) return@launch
                        if (original !== target && original.state.value.current
                                ?.id != from
                        ) {
                            return@launch
                        }
                        when {
                            tile.workspaceId in home.ended.value || target.state.value.isGone -> {
                                chat.say(R.string.chat_gone)
                            }

                            available -> {
                                visits = visits + (source to room.bookmark())
                                current = tile.workspaceId
                            }

                            !target.state.value.isMissed -> {
                                chat.say(R.string.chat_gone)
                            }

                            connection == Connection.Offline -> {
                                chat.say(R.string.chat_offline)
                            }

                            else -> {
                                chat.say(R.string.chat_missed)
                            }
                        }
                    }
            }
        }
    }
}

@Composable
private fun WorkspaceSession(
    home: OrganizationHome,
    workspaceId: String,
    connection: Connection,
    fields: SessionFields,
    host: String,
    onBack: () -> Unit,
    onDraft: (ChatAddress) -> Unit,
    onChat: (String, TileContent.Chat, OpenedChat) -> Unit,
) {
    val rooms = remember(home, workspaceId) { home.rooms.open(workspaceId) }
    val sessions by rooms.state.collectAsState()
    val workspace by remember(home, workspaceId) { home.workspace(workspaceId) }.collectAsState(initial = null)
    // Not when the phone was turned, or another app was in front.
    var hasArrived by rememberSaveable { mutableStateOf(false) }
    // Home keeps what is saved here for the next visit, which is another arrival.
    val activity = LocalActivity.current
    DisposableEffect(activity) { onDispose { if (activity?.isChangingConfigurations != true) hasArrived = false } }
    // Only what is really on screen counts as seen.
    LifecycleStartEffect(home, rooms) {
        home.show(workspaceId)
        if (!hasArrived) rooms.arrive()
        hasArrived = true
        rooms.appear()
        onStopOrDispose {
            // The turned phone shows the same again, with what can still be undone.
            if (activity?.isChangingConfigurations != true) rooms.leave()
            home.leave(workspaceId)
        }
    }
    val rights = remember(workspace) { workspace?.let { SessionRights.of(it, home.viewerId) } }
    val mayWrite = rights?.mayWrite == true
    val room = sessions.current
    if (mayWrite && room != null) StayConnected(home, workspaceId, room)
    KeepUnsent(fields, home, rooms)
    val front = remember(home, workspaceId) { SessionInFront() }
    val links = remember(home, host) { DetailsLinks(host, home.slug) }
    val drafts = remember(fields, workspaceId) { fields.drafts(workspaceId) }
    val around =
        rememberWorkspaceDesk(
            home,
            workspaceId,
            connection,
            links,
            front.requests(home, fields, workspaceId, onDraft),
            drafts,
        )

    val title = title(workspace, sessions)
    val wait = rememberChatWait()
    if (room == null || sessions.isGone) {
        SessionFrame(title, onBack, onSessions = null, onMore = null, isCovered = false) {
            CompositionLocalProvider(LocalChatWait provides wait) {
                NoSession(rooms, sessions, connection == Connection.Offline, onBack)
            }
        }
        return
    }
    // Going back to a session shows it where it was left.
    val newChats = rememberNewChats(around, fields)
    SessionContent(room, around.around?.sleep, newChats, wait) {
        val chat = remember(home, workspaceId, room.id) { home.chats.open(workspaceId, room.id) }
        if (!room.isNew) StayCurrent(home, workspaceId, room.id, chat)
        val app = LocalContext.current.packageName
        val scope = rememberCoroutineScope()
        val requests =
            remember(app, onBack, rooms, fields, chat) {
                Requests(app, onBack, chat.address, rooms, scope, newChats)
            }
        val desk = remember(home, chat) { home.desk(workspaceId, room.id) }
        val sending by desk.sender.state.collectAsState()
        val known by desk.state.collectAsState()
        val session = remember(home, fields, chat) { fields.session(home, chat.address) }
        val changing = session.above.changing
        val canWrite = mayWrite && (!room.isClosed || sessions.rights.canEdit)
        val shared = workspace?.let { it.following != null } ?: true
        val pending = if (shared) Author(null) else null
        val reading = rights?.isViewOnly == true && !room.isClosed
        val viewer =
            if (reading) {
                val viewerWorkspace = workspace.takeIf { reading && !room.isAtWork }
                val shown =
                    remember(chat, desk, viewerWorkspace) {
                        val history = chat.state.map { it.transcript }.distinctUntilChanged()
                        combine(history, desk.hiddenPlans) { transcript, hidden ->
                            // A viewer has no field to keep the desk following the transcript.
                            val problem =
                                viewerWorkspace?.let {
                                    trouble(TroubleFacts(home.viewerId, transcript, workspace = it))
                                }
                            transcript?.viewerAsk(hidden) to problem.recovery?.turnId
                        }.flowOn(Dispatchers.Default)
                    }
                shown.collectAsState(initial = null).value
            } else {
                null
            }
        val viewerAsk = viewer?.first
        val writers by key(home, chat) { remember { home.writers(chat) }.collectAsState(emptyMap()) }
        val live =
            rememberLiveChat(
                chat = chat,
                link = if (mayWrite) home.links.open(workspaceId) else null,
                sentIds = desk.sender.sentIds,
                facts =
                    ChatFacts(
                        agentId = room.agentId,
                        isNew = room.isNew,
                        // Where they lie, not what was pushed since: that would read every open file anew.
                        repositories = workspace?.repositories.orEmpty().map { it.copy(github = null) },
                        isOffline = connection == Connection.Offline,
                        isWorking = room.state == RoomState.Working,
                        isAskingPerson = room.state == RoomState.NeedsYou,
                        showsInBetween = around.showsInBetween,
                        outgoing = remember(sending.outgoing) { sending.outgoing.map { it.named } },
                        sentNames = sending.sentNames,
                        replaced = sending.outgoing.firstNotNullOfOrNull { it.replaces },
                        authors = authors(writers),
                        unknownWriter = pending,
                        changing = changing ?: sending.rows.firstNotNullOfOrNull { it.message.replaces },
                        canBranch = canWrite,
                        canChange = canWrite,
                        stopped = if (canWrite) stopped(home, known.stopped) else null,
                        isStopping = sending.stop == StopState.Stopping,
                        reconnectingSince = known.reconnecting?.since?.toEpochMilli(),
                        planResults = known.planResults,
                        recoveryTurn = if (reading && viewer != null) viewer.second else known.trouble.recovery?.turnId,
                        viewerPlan = viewerAsk as? ViewerAsk.Review,
                        pendingPlan = if (reading) null else known.asks.cards.firstOrNull { it.ask is Plan },
                        inCards = setOfNotNull(viewerAsk?.takeUnless { it is ViewerAsk.Review }?.id),
                        merges = around.merges(),
                    ),
                requests = requests,
            )
        val field =
            if (canWrite) {
                rememberField(home, fields, chat.address, workspace, sessions, room, live, connection)
            } else {
                null
            }
        val signIn: (ConnectedTool) -> Unit = { tool ->
            scope.launch {
                try {
                    val page = rooms.tools.signIn(tool)
                    if (!live.phone.browse(page)) live.say(R.string.above_notice_not_done)
                } catch (_: CloudFailure) {
                    live.say(R.string.above_notice_not_done)
                }
            }
        }
        val archived =
            if (rights?.mayUnarchive == true) {
                remember(session, live) { SessionQueue(session, live) }
            } else {
                null
            }
        val undo =
            archived?.takeIf { sending.deleted != null }?.let {
                abovePill(known.copy(send = sending), it.above, it)
            }
        SideEffect {
            requests.field = field
            requests.opened = live
            requests.review = around::openReview
            requests.visit = { onChat(room.id, it, live) }
        }
        if (field != null) ShowOpened(field, live, around) { onChat(room.id, it, live) }
        front.Follow(live, field?.composer)
        if (newChats.showPage(room, field, sending)) return@SessionContent
        val missing = live.state as? ChatContentState.Nothing
        val isMaking = workspace?.state?.known == WorkspaceState.Creating
        val deskNotice = around.notice()
        val name = room.title.orEmpty()
        val canReadFiles =
            around.around
                ?.changes
                ?.state
                ?.collectAsState()
                ?.value
                ?.opensFiles == true
        ChatScreens(
            live,
            name,
            changes = { around.changesOf(it) },
            onFile = if (canReadFiles) around::openTurnFile else null,
            draftFile = { id, close ->
                DraftFile(field?.composer, id, live, close)
            },
            ask = {
                id,
                onClose,
                ->
                field?.Ask(id, name, onClose)
            },
            asleep = { around.Asleep() },
            asleepLine = title.place,
        ) {
            Dropping(field?.composer) {
                val covered =
                    front.readsTools || field?.isCovered == true || archived?.above?.menu?.isOpen == true ||
                        around.isCovered
                val visibleField = field?.takeIf { missing == null && !it.isHidden() }
                // The menu can open and close between measurements of the controls.
                visibleField?.OpenOnce(covered)
                SessionFrame(
                    title =
                        when {
                            missing?.why == ChatContentState.Nothing.Why.Gone -> noChat(workspace)

                            // At that moment no agent works.
                            known.reconnecting != null && sessions.isOnlyOneAtWork(room) -> title.copy(mark = null)

                            title.mark == SessionMark.Working && live.showsWork -> title.copy(mark = null)

                            else -> title
                        },
                    onBack = onBack,
                    onSessions = around.onSessions?.takeIf { missing == null },
                    onMore = around.onMore?.takeIf { missing == null },
                    isCovered = covered,
                    veil = field?.let { Modifier.dropVeil(it.composer.state.drop) } ?: Modifier,
                    // What passes comes before what lasts, or its Undo is gone before anybody saw it.
                    notice = field?.notice ?: undo ?: noticeOf(live) ?: deskNotice,
                    underControls = live.state is ChatContentState.Messages,
                    chatScroll = live.reading?.list,
                    above = {
                        SessionAbove(
                            around,
                            live,
                            field,
                            archived,
                            sending,
                            viewerAsk.takeIf { reading && missing == null },
                            visible = missing == null && !front.readsTools,
                        )
                    },
                    // What can't be read can't be answered.
                    field = visibleField?.let { { it.Field() } },
                    low = { field?.composer?.state?.photosHeight ?: 0.dp },
                    isWriting = field?.composer?.state?.run { isFocused || hasPhotos } == true,
                    over = {
                        field?.Over(signIn)
                        if (field == null && front.readsTools) {
                            ViewerTools(rooms, signIn) { front.readsTools = false }
                        }
                        if (archived != null) AboveMenuLayer(archived.above.menu)
                        around.Over()
                    },
                ) { padding ->
                    if (isMaking && live.state == ChatContentState.Empty) {
                        CreatingWorkspace(workspace?.madeAt?.toEpochMilli(), padding)
                    } else {
                        ChatMessages(live, padding, changes = { around.changesOf(it) })
                    }
                }
            }
        }
    }
}

@Composable
private fun SessionContent(
    room: Room,
    sleep: WorkspaceSleep?,
    newChats: NewChats,
    wait: ChatWait,
    content: @Composable () -> Unit,
) {
    CompositionLocalProvider(
        LocalWorkspaceSleep provides sleep.takeUnless { newChats.editing(room) },
        LocalNewChats provides newChats,
        LocalChatWait provides wait,
    ) {
        rememberSaveableStateHolder().SaveableStateProvider(room.id, content)
    }
}

@Composable
private fun authors(writers: Map<String, Writer>): Map<String, Author?> {
    val former = stringResource(R.string.session_former_member)
    val unknown = stringResource(R.string.session_unknown_writer)
    return remember(writers, former, unknown) {
        writers.mapValues { (_, writer) ->
            when (writer.kind) {
                Writer.Kind.Viewer -> null
                Writer.Kind.Member -> Author(writer.name ?: former, writer.picture)
                Writer.Kind.PendingName -> Author(null)
                Writer.Kind.UnavailableName -> Author(unknown)
                Writer.Kind.NoReceipt -> Author(unknown, withoutReceipt = true)
            }
        }
    }
}

/** A viewer has no message field or connection to the agent. */
@Composable
private fun ViewerTools(
    rooms: WorkspaceRooms,
    signIn: (ConnectedTool) -> Unit,
    close: () -> Unit,
) {
    var shown by remember(rooms) { mutableStateOf(ChatTools.State(isLoading = true)) }
    var attempt by remember { mutableIntStateOf(0) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(rooms, lifecycle, attempt) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { rooms.tools.follow { shown = it } }
    }
    ToolsSheet(true, shown, { _, _ -> }, { attempt++ }, close, signIn)
}

/** The session on screen, for what opens around it. */
@Stable
private class SessionInFront {
    private var composer: Composer? by mutableStateOf(null)
    var readsTools by mutableStateOf(false)

    /** A message to go to, with its session, which can still be on its way to the screen. */
    private var goal: Pair<String, String>? by mutableStateOf(null)

    @Composable
    fun requests(
        home: OrganizationHome,
        fields: SessionFields,
        workspaceId: String,
        onDraft: (ChatAddress) -> Unit,
    ): WorkspaceDeskRequests {
        val composer = composer
        // A saved field may already be full when the page opens after a restart.
        val drafts = fields.composers.drafts
        val restored by produceState(drafts.isRestored, drafts) {
            drafts.restored()
            value = true
        }
        return remember(home, fields, workspaceId, composer, restored, onDraft) {
            WorkspaceDeskRequests(
                send =
                    if (home.sends) {
                        { chatId, job -> fields.give(home, home.chats.open(workspaceId, chatId).address, job) }
                    } else {
                        null
                    },
                visitDraft = onDraft,
                attach = if (restored) fields.composers::attach else null,
                goTo = { chatId, messageId -> goal = chatId to messageId },
                openContext = composer?.let { it::showContext },
                openTools = composer?.let { it::showTools } ?: { readsTools = true },
            )
        }
    }

    @Composable
    fun Follow(
        chat: OpenedChat,
        composer: Composer?,
    ) {
        SideEffect {
            this.composer = composer
            if (composer != null) readsTools = false
        }
        val goal = goal?.takeIf { (chatId) -> chatId == chat.id } ?: return
        LaunchedEffect(chat, goal) {
            chat.goTo(goal.second)
            this@SessionInFront.goal = null
        }
    }
}

@Composable
private fun stopped(
    home: OrganizationHome,
    stops: Map<String, Stopped>,
): Map<String, Stopped> {
    val ids =
        remember(home, stops) {
            stops.values
                .filterIsInstance<Stopped.By>()
                .map { it.id }
                .toSet() - home.viewerId
        }
    val others by remember(home, ids) { home.stopperNames(ids) }.collectAsState(emptyMap())
    return remember(home, stops, others) {
        stops.mapValues { (_, stop) ->
            when {
                stop !is Stopped.By -> stop
                stop.id == home.viewerId -> Stopped.Here
                else -> stop.copy(writer = others[stop.id])
            }
        }
    }
}

/** What another app holds over the session can be dropped anywhere on it. */
@Composable
private fun Dropping(
    composer: Composer?,
    content: @Composable () -> Unit,
) {
    // The session stays the same one when the person begins or ceases to be able to write.
    val session = remember { movableContentOf<@Composable () -> Unit> { it() } }
    if (composer == null) {
        session(content)
    } else {
        DropArea(composer.state.drop, composer.rules, composer::take) { session(content) }
    }
}

/** A new session with words that aren't sent yet stays in the list, and one without is gone when it is left. */
@Composable
private fun KeepUnsent(
    fields: SessionFields,
    home: OrganizationHome,
    rooms: WorkspaceRooms,
) {
    LaunchedEffect(fields, home, rooms) {
        val drafts = fields.composers.drafts
        // Until both are read, a session only seems to have none.
        drafts.restored()
        home.senders.restored()
        val here = { chat: ChatAddress ->
            chat.workspace.placement == rooms.address.placement &&
                chat.workspace.workspaceId.equals(rooms.address.workspaceId, ignoreCase = true) &&
                chat.workspace.organizationId.equals(rooms.address.organizationId, ignoreCase = true)
        }
        launch {
            // A deleted chat cannot accept a draft, even after a restart. Move it before opening its replacement.
            combine(rooms.deleted, drafts.all) { deleted, words ->
                words.keys.filter { here(it) && it.chatId in deleted && words[it]?.revision?.isInSession != false }
            }.distinctUntilChanged().collect { lost ->
                for (chat in lost) {
                    fields.composers.awaitImports(chat)
                    drafts.awaitSubmission(chat)
                    val draft = drafts[chat]
                    if (draft.isEmpty || draft.revision?.isInSession == false) continue
                    val next = chat.copy(chatId = UUID.randomUUID().toString())
                    if (drafts.move(chat, next).await()) rooms.recovered(chat.chatId, next.chatId)
                }
            }
        }
        launch {
            rooms.dropped.collect { dropped ->
                val chats = drafts.unsent.value.keys
                chats.filter { here(it) && it.chatId in dropped }.forEach { chat -> drafts.change(chat) { Draft() } }
            }
        }
        combine(drafts.unsent, home.senders.unsent) { words, messages -> words.keys + messages }
            .map { chats -> chats.filter(here).mapTo(mutableSetOf()) { it.chatId } }
            .distinctUntilChanged()
            .collect(rooms::keep)
    }
}

/** What the person taps in the field opens over the session. */
@Composable
private fun ShowOpened(
    field: SessionField,
    chat: OpenedChat,
    around: WorkspaceDesk,
    onChat: (TileContent.Chat) -> Unit,
) {
    val visit by rememberUpdatedState(onChat)
    var returnsToField by rememberSaveable { mutableStateOf(false) }
    if (returnsToField && chat.stack.all.isEmpty() && !around.isCovered) {
        LaunchedEffect(field.composer) {
            returnsToField = false
            field.composer.state.write()
        }
    }
    LaunchedEffect(field.session, chat, around) {
        field.session.shown.collect { shown ->
            when (shown) {
                is Shown.Named -> {
                    returnsToField = chat.show(shown.pill, around) && shown.wasWriting
                }

                is Shown.Tile -> {
                    when (val content = shown.content) {
                        is TileContent.Chat -> {
                            visit(content)
                        }

                        is TileContent.Comment -> {
                            around.openComment(content)
                        }

                        is TileContent.Quote -> {
                            chat.goTo(content.messageId)
                        }

                        is TileContent.File -> {
                            val tile =
                                field.composer.look.value.tiles
                                    .firstOrNull { it.content == content } ?: return@collect
                            val path = (tile.state as? TileState.Ready)?.path
                            if (content.place.isEmpty() && path != null) {
                                chat.openFile(path)
                            } else {
                                chat.open(Opened.Kind.DraftFile, tile.id)
                            }
                        }

                        is TileContent.PastedText -> {
                            return@collect
                        }
                    }
                }
            }
        }
    }
}

/** Only a page over this chat needs to give the field back its cursor. */
private fun OpenedChat.show(
    pill: Pill,
    desk: WorkspaceDesk,
): Boolean =
    when (pill) {
        is Pill.File -> {
            openFile(pill.path)
            true
        }

        is Pill.PullRequest -> {
            val here = desk.openReview(pill.url)
            if (!here) phone.open(pill.url)
            here
        }

        is Pill.Command, is Pill.Folder, is Pill.Skill -> {
            false
        }
    }

private class Requests(
    private val app: String,
    private val onBack: () -> Unit,
    private val source: ChatAddress,
    private val rooms: WorkspaceRooms,
    private val scope: CoroutineScope,
    private val newChats: NewChats,
) : ChatRequests {
    var field: SessionField? = null
    lateinit var opened: OpenedChat
    var review: (String) -> Boolean = { false }
    var visit: (TileContent.Chat) -> Unit = {}

    override fun openChat(tile: TileContent.Chat): Unit = visit(tile)

    override fun openReview(url: String): Boolean = review(url)

    override fun change(asked: Asked) {
        field?.change(asked)
    }

    override fun quote(
        messageId: String,
        words: String,
    ) {
        val composer = field?.composer ?: return
        val written = composer.state.words
        val current = written.words
        written.show(EditedWords(current, current.text.length))
        composer.attach(TileContent.Quote(messageId, words))
    }

    override fun branch(said: Said) {
        val field = field ?: return
        val messages = opened.state as? ChatContentState.Messages ?: return
        val room =
            rooms.state.value.current
                ?.takeIf { it.id == source.chatId } ?: return
        val choice =
            field.composer.look.value.agent.choice ?: room.last
                ?: room.agentId?.let { AgentChoice(it, "", permissionMode = AgentChoice.FULL) }
        scope.launch {
            val handoff =
                messages.chat.page.sideChat(
                    said.id,
                    room.title ?: "New chat",
                    choice?.copy(speed = null),
                    messages.hasOlder,
                )
                    ?: return@launch
            val now = rooms.state.value
            if (now.current?.id != source.chatId || !now.rights.canStart || this@Requests.field == null) return@launch
            newChats.begin(handoff)
        }
    }

    override fun updateApp(): Unit = opened.phone.open("https://play.google.com/store/apps/details?id=$app")

    override fun goHome() = onBack()
}

/** The messages of one session, as long as it is shown. */
@Composable
private fun StayCurrent(
    home: OrganizationHome,
    workspaceId: String,
    roomId: String,
    chat: Chat,
) {
    WhileStarted(chat) {
        launch { chat.stayCurrent() }
        val rooms = home.rooms.open(workspaceId)
        chat.state.mapNotNull { it.transcript }.collect { rooms.know(roomId, it) }
    }
}

internal val Room.agentId: String?
    get() =
        when (val agent = agent) {
            is ServerValue.Known -> agent.value.wireName
            is ServerValue.Unknown -> agent.raw
            null -> null
        }

/** The connection to the workspace itself. For a session that the server knows, the cards above the field keep it. */
@Composable
private fun StayConnected(
    home: OrganizationHome,
    workspaceId: String,
    room: Room,
) {
    if (room.isNew || room.isClosed) WhileStarted(home, workspaceId) { home.links.open(workspaceId).stayOpen() }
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

/** The title above a chat that is gone, which has no name any more. */
@Composable
private fun noChat(workspace: Workspace?) =
    SessionTitle(stringResource(R.string.session_chat), workspace?.repositoryName.orEmpty())

private fun RoomsState.isOnlyOneAtWork(room: Room): Boolean =
    mark == RoomsMark.Working && open.orEmpty().none { it.id != room.id && it.state == RoomState.Working }

@Composable
private fun title(
    workspace: Workspace?,
    sessions: RoomsState,
): SessionTitle {
    if (workspace == null) return SessionTitle("", "")
    val isAsleep = workspace.state.known == WorkspaceState.Stopped && workspace.archivedAt == null
    val chat = sessions.current?.title?.takeUnless { it == workspace.displayName }
    val session = if (isAsleep) stringResource(R.string.session_asleep) else chat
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
