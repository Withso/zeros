package build.zeros.session

import android.text.format.DateUtils
import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.res.stringResource
import build.zeros.composer.Composer
import build.zeros.composer.ComposerLook
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.above.ComposerPill
import build.zeros.composer.above.LocalWorkspaceSleep
import build.zeros.composer.above.WakeRow
import build.zeros.composer.field.ComposerField
import build.zeros.composer.over.AddableChats
import build.zeros.composer.over.ComposerOver
import build.zeros.composer.rememberComposer
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.above.DeskState
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.ChatPicker
import build.zeros.core.composer.ConnectedTool
import build.zeros.core.composer.SuggestionPlace
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.WritableChats
import build.zeros.core.home.Connection
import build.zeros.core.home.OrganizationHome
import build.zeros.core.known
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomsState
import build.zeros.core.send.WaitReason
import build.zeros.core.turns.Asked
import build.zeros.session.above.AboveMenuLayer
import build.zeros.session.above.AboveNotice
import build.zeros.session.above.PlanHint
import build.zeros.session.above.abovePill
import build.zeros.session.above.cards
import build.zeros.session.above.hasWakeRow
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.OpenedChat
import build.zeros.session.workspace.startFailure
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlin.time.Duration.Companion.minutes

/** The message field of the session on screen, in the places that the frame has for it. */
@Stable
internal class SessionField(
    val session: OpenSession,
    val composer: Composer,
    private val look: ComposerLook,
    private val chats: AddableChats,
    private val cards: SessionCards,
    private val desk: DeskState,
    private val chat: OpenedChat,
    private val workspace: Workspace?,
    private val room: Room,
    private val creator: String?,
) {
    val notice: (@Composable () -> Unit)?
        get() = look.notice?.let { { ComposerPill(it, composer) } } ?: abovePill(desk, cards.above, cards)

    /** A menu lies over the screen. */
    val isCovered: Boolean get() = composer.state.isCovered || cards.above.menu.isOpen

    /** The keyboard belongs to a card, or nothing can be sent at all. */
    @Composable
    fun isHidden(): Boolean = desk.isCloudOff || cards.isFieldInWay(desk, composer)

    @Composable
    fun Above() {
        val model = desk.trouble?.modelName(look.agent, room.last)
        val sleep = LocalWorkspaceSleep.current
        // The list says it itself.
        val button =
            sleep
                ?.button
                ?.collectAsState()
                ?.value
                .takeIf { look.list == null && desk.hasWakeRow(it) }
        cards.Show(desk, composer, chat, workspace, model, creator, look.list != null, button != null)
        val shown = desk.cards(cards.above.isNotSaved, button != null)
        PlanHint(look.planHint.takeIf { look.list == null && !desk.isCloudOff && shown.isEmpty() }, composer)
        if (sleep != null && button != null) WakeRow(button, startFailure(), sleep::start)
        ComposerAbove(look, composer, composer.dictation)
    }

    @Composable
    fun Field() {
        if (room.isNew) OpenOnce()
        ComposerField(look, composer.state, composer, composer.dictation, home = workspace?.namesHome.orEmpty())
    }

    @Composable
    private fun OpenOnce() {
        // Turning the phone keeps the decision, leaving the chat gives the next visit its own.
        var decided by rememberSaveable { mutableStateOf(false) }
        val activity = LocalActivity.current
        DisposableEffect(composer) {
            onDispose { if (activity?.isChangingConfigurations != true) decided = false }
        }
        if (decided) return
        val send by session.desk.sender.state
            .collectAsState()
        val state = composer.state
        val busy = LocalFieldCovered.current || state.isFocused || state.hasPhotos
        if (!busy && (!send.isReady || workspace?.state?.known == WorkspaceState.Creating)) return
        SideEffect {
            decided = true
            if (!busy && send.rows.isEmpty() && send.outgoing.isEmpty()) state.write()
        }
    }

    @Composable
    fun Over(onSignIn: (ConnectedTool) -> Unit) {
        ComposerOver(look, composer.state, composer, chats, onSignIn = onSignIn)
        AboveMenuLayer(cards.above.menu)
    }

    /** What the ask [id] holds, on the whole screen. */
    @Composable
    fun Ask(
        id: String,
        title: String,
        onClose: () -> Unit,
    ): Unit = cards.Page(id, desk, composer, chat, workspace, title, onClose)

    fun change(asked: Asked): Unit = cards.change(asked)
}

@Composable
internal fun rememberField(
    home: OrganizationHome,
    fields: SessionFields,
    chat: ChatAddress,
    workspace: Workspace?,
    sessions: RoomsState,
    room: Room,
    /** The messages that it writes to. */
    opened: OpenedChat,
    connection: Connection,
): SessionField {
    val workspaceId = chat.workspace.workspaceId
    val session = remember(home, fields, chat) { fields.session(home, chat) }
    val composer =
        rememberComposer(
            composers = fields.composers,
            chat = chat,
            link = remember(home, workspaceId) { home.composerLink(workspaceId) },
            place =
                remember(home, workspaceId, workspace?.checkoutPath, workspace?.repository, workspace?.repositories) {
                    home.place(workspaceId, workspace)
                },
            session = session,
        )
    WhileStarted(composer) { composer.followUsage() }
    LaunchedEffect(session, opened) {
        session.quoted.collectLatest { id ->
            opened.goTo(id)
            val missing = snapshotFlow { opened.shown.missesQuote(id) }.filterNotNull().first()
            if (missing) session.above.say(AboveNotice.QuoteMissing)
        }
    }
    val look by composer.look.collectAsState()
    // A connection made on the Mac doesn't send an event to the phone.
    if (room.isNew && (look.agent.offered.hasNone || look.agent.unavailable != null)) {
        WhileStarted(composer) {
            while (true) {
                delay(CHECK_AGENTS)
                composer.loadAgents()
            }
        }
    }
    val desk by session.desk.state.collectAsState()
    val cards = rememberCards(session, composer, opened, room)
    val link by home.links
        .open(workspaceId)
        .interruption
        .collectAsState()
    val waiting = link != Connection.Live || desk.send.isUpdating
    var lasting by remember(session, waiting) { mutableStateOf(false) }
    LaunchedEffect(session, waiting) {
        if (waiting) {
            delay(Connection.PATIENCE)
            lasting = true
        }
    }
    val shown = desk.showConnection(connection, link, lasting)
    val creator =
        if (desk.trouble != null ||
            desk.send.rows.isNotEmpty()
        ) {
            home.otherName(workspace?.creatorUserId)
        } else {
            null
        }
    return SessionField(
        session,
        composer,
        look,
        if (composer.state.isAddingChats) addable(home, chat, sessions) else AddableChats(),
        cards,
        shown,
        opened,
        workspace,
        room,
        creator,
    )
}

/** A lost live link explains a wait, but says nothing about whether a message reached the server. */
private fun DeskState.showConnection(
    account: Connection,
    link: Connection,
    lasting: Boolean,
): DeskState {
    val server = lasting && (link == Connection.Updating || send.isUpdating)
    val updating = account != Connection.Offline && (account == Connection.Updating || server)
    if (!lasting && account == Connection.Live) {
        if (!send.isUpdating) return this
        val rows = send.rows.map { if (it.reason == WaitReason.Update) it.copy(reason = WaitReason.Nothing) else it }
        return copy(send = send.copy(rows = rows, isUpdating = false))
    }
    val wait = if (updating) WaitReason.Update else WaitReason.Connection
    val rows =
        send.rows.map { row ->
            when (row.reason) {
                WaitReason.Agent, WaitReason.Nothing, WaitReason.Connection, WaitReason.Update -> {
                    row.copy(
                        reason = wait,
                    )
                }

                else -> {
                    row
                }
            }
        }
    return copy(send = send.copy(rows = rows, isUpdating = updating))
}

@Composable
internal fun OrganizationHome.otherName(id: String?): String? {
    if (id == null || id == viewerId) return null
    return key(this, id) { remember { memberName(id) }.collectAsState(null).value }
}

/** Null while the answer might be on a page that goTo is still loading. Read errors have their own notice. */
private fun ChatContentState.missesQuote(id: String): Boolean? =
    when {
        this == ChatContentState.Loading -> null
        this == ChatContentState.Empty -> true
        this !is ChatContentState.Messages || isMissingOlder -> false
        chat.placeOf(id) >= 0 -> false
        hasOlder || isGettingNews -> null
        else -> true
    }

/** What the names of files belong to in a copied message. */
private val Workspace.namesHome: String get() = if (repositories.orEmpty().size > 1) id else repository

private fun OrganizationHome.place(
    workspaceId: String,
    workspace: Workspace?,
): SuggestionPlace {
    val repositories = workspace?.repositories.orEmpty()
    return SuggestionPlace(
        organizationId = organizationId,
        workspaceId = workspaceId,
        checkoutPath = workspace?.checkoutPath,
        repository = workspace?.repository,
        repositories =
            repositories
                .takeIf { it.size > 1 }
                .orEmpty()
                .mapNotNull { it.checkoutPath?.substringAfterLast('/')?.to(it.repository) }
                .toMap(),
    )
}

@Composable
private fun addable(
    home: OrganizationHome,
    chat: ChatAddress,
    sessions: RoomsState,
): AddableChats {
    val here = chat.workspace.workspaceId
    val picker = remember(home, here) { ChatPicker(home, readingFrom = here) }
    val others by picker.chats.collectAsState(initial = WritableChats())
    var words by remember(chat) { mutableStateOf("") }
    val name = stringResource(R.string.session_this_workspace)
    return remember(chat, sessions, words, name, others, picker) {
        val now = System.currentTimeMillis()

        fun matches(list: RoomsState) = if (words.isBlank()) list.open.orEmpty() + list.closed else list.named(words)

        fun row(
            workspace: String,
            room: Room,
        ) = AddableChats.Chat(
            TileContent.Chat(workspace, room.id, room.title.orEmpty()),
            room.at?.let { DateUtils.getRelativeTimeSpanString(it.toEpochMilli(), now, MINUTE).toString() }.orEmpty(),
        )
        val groups = mutableListOf<AddableChats.Group>()
        val own = matches(sessions).filter { it.id != chat.chatId && !it.isNew && !it.title.isNullOrBlank() }
        if (own.isNotEmpty()) groups += AddableChats.Group(name, own.map { row(here, it) })
        for ((_, workspaces) in others.groups.orEmpty().groupBy { it.workspace.repository }) {
            val chats =
                workspaces.flatMap { (workspace, rooms) ->
                    val all = workspace.displayName.contains(words, true) || workspace.repository.contains(words, true)
                    (if (all) rooms else matches(RoomsState(open = rooms))).map { row(workspace.id, it) }
                }
            if (chats.isNotEmpty()) groups += AddableChats.Group(workspaces.first().workspace.repositoryName, chats)
        }
        AddableChats(groups) {
            words = it
            picker.search(it)
        }
    }
}

private val CHECK_AGENTS = 1.minutes

private const val MINUTE = DateUtils.MINUTE_IN_MILLIS
