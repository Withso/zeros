package build.zeros.session

import android.text.format.DateUtils
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import build.zeros.composer.Composer
import build.zeros.composer.ComposerLook
import build.zeros.composer.above.ComposerAbove
import build.zeros.composer.above.ComposerPill
import build.zeros.composer.field.ComposerField
import build.zeros.composer.over.AddableChats
import build.zeros.composer.over.ComposerOver
import build.zeros.composer.rememberComposer
import build.zeros.core.Workspace
import build.zeros.core.above.DeskState
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.SuggestionPlace
import build.zeros.core.composer.TileContent
import build.zeros.core.home.Connection
import build.zeros.core.home.OrganizationHome
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomsState
import build.zeros.core.send.WaitReason
import build.zeros.core.turns.Asked
import build.zeros.session.above.AboveMenuLayer
import build.zeros.session.above.PlanHint
import build.zeros.session.above.abovePill
import build.zeros.session.above.cards
import build.zeros.session.chat.OpenedChat
import kotlinx.coroutines.delay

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
        cards.Show(desk, composer, chat, workspace, model, isHidden = look.list != null)
        val clear = look.list == null && !desk.isCloudOff && desk.cards(cards.above.isNotSaved).isEmpty()
        PlanHint(look.planHint.takeIf { clear }, composer)
        ComposerAbove(look, composer, composer.dictation)
    }

    @Composable
    fun Field(): Unit =
        ComposerField(look, composer.state, composer, composer.dictation, home = workspace?.namesHome.orEmpty())

    @Composable
    fun Over() {
        ComposerOver(look, composer.state, composer, chats)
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
                remember(home, workspaceId, workspace?.checkoutPath, workspace?.repositories) {
                    home.place(workspaceId, workspace)
                },
            session = session,
        )
    WhileStarted(composer) { composer.followUsage() }
    val look by composer.look.collectAsState()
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
    return SessionField(session, composer, look, addable(chat, sessions), cards, shown, opened, workspace, room)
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
        repositories =
            repositories
                .takeIf { it.size > 1 }
                .orEmpty()
                .mapNotNull { it.checkoutPath?.substringAfterLast('/')?.to(it.repository) }
                .toMap(),
    )
}

/** The other sessions of this workspace that have a name, for "Add chat". */
@Composable
private fun addable(
    chat: ChatAddress,
    sessions: RoomsState,
): AddableChats {
    var words by remember(chat) { mutableStateOf("") }
    val name = stringResource(R.string.session_this_workspace)
    val group =
        remember(chat, sessions, words, name) {
            val rooms = if (words.isBlank()) sessions.open.orEmpty() + sessions.closed else sessions.named(words)
            val now = System.currentTimeMillis()
            val chats =
                rooms.filter { it.id != chat.chatId && !it.isNew && it.title != null }.map { room ->
                    AddableChats.Chat(
                        TileContent.Chat(chat.workspace.workspaceId, room.id, room.title.orEmpty()),
                        room.at
                            ?.let {
                                DateUtils.getRelativeTimeSpanString(
                                    it.toEpochMilli(),
                                    now,
                                    MINUTE,
                                )
                            }?.toString()
                            .orEmpty(),
                    )
                }
            AddableChats.Group(name, chats)
        }
    return AddableChats(listOf(group).filter { it.chats.isNotEmpty() }, onSearch = { words = it })
}

private const val MINUTE = DateUtils.MINUTE_IN_MILLIS
