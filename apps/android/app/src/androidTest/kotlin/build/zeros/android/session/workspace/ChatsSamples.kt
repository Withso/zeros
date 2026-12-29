package build.zeros.android.session.workspace

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import build.zeros.android.session.SessionSamples
import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.composer.UnsentDraft
import build.zeros.core.home.Connection
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomRights
import build.zeros.core.rooms.RoomSearchState
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.RoomsState
import build.zeros.session.SessionFrame
import build.zeros.session.SessionMark
import build.zeros.session.SessionTitle
import build.zeros.session.workspace.ChatMenu
import build.zeros.session.workspace.ChatMenuActions
import build.zeros.session.workspace.ChatMenuPage
import build.zeros.session.workspace.ChatsActions
import build.zeros.session.workspace.ChatsMenu
import build.zeros.session.workspace.ChatsPage
import build.zeros.session.workspace.ShareMenu
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import java.io.IOException
import java.time.ZonedDateTime

/** The chats of the drawings. */
internal object ChatsSamples {
    val NOW: ZonedDateTime = ZonedDateTime.parse("2026-10-14T15:00:00Z")
    const val WORKSPACE = "iOS native redesign"

    private fun ago(
        minutes: Long = 0,
        hours: Long = 0,
        days: Long = 0,
    ) = NOW
        .minusMinutes(minutes)
        .minusHours(hours)
        .minusDays(days)
        .toInstant()

    val rows = Room("1", "Working rows", "Running the iOS tests", ago(12), RoomState.Working)
    val snapshots = Room("2", "Snapshots on both phones", "Which size first?", ago(4), RoomState.NeedsYou)
    val easing = Room("3", "Easing on the desktop", "Done. The curve has four numbers.", ago(hours = 2), RoomState.Done)
    val note = Room("4", "Release note", "Working rows now move like on the Mac.", ago(days = 1))
    val closed =
        listOf(
            "First try with a film" to 5L,
            "Which loader?" to 6L,
            "Colours of the states" to 8L,
            "Icons in the menus" to 9L,
            "Old puzzle vectors" to 12L,
            "Names" to 14L,
        ).map { (name, days) -> Room(name, name, "Not shown", ago(days = days), isClosed = true) }

    val state =
        RoomsState(
            open = listOf(rows, snapshots, easing, note),
            closed = closed,
            current = rows,
            rights = RoomRights(canStart = true, canEdit = true),
        )

    val viewOnly = state.copy(rights = RoomRights())

    /** The server didn't answer. */
    val unreachable: CloudFailure =
        runBlocking {
            val client = CloudClient("https://api.example.com") { throw IOException() }
            try {
                client.chats(WorkspaceAddress(Placement.Cloud, "organization", "workspace"))
                error("it answered")
            } catch (failure: CloudFailure) {
                failure
            }
        }

    /** So long that no row has room for it. */
    val longName = "Snapshots on both phones and in the gallery, with every size of text and in both directions"
}

/** The parts of the session about its chats, and what was done with them. */
internal class FakeChats {
    var state by mutableStateOf(ChatsSamples.state)
    var search by mutableStateOf(RoomSearchState())
    var connection by mutableStateOf(Connection.Live)
    var canUnarchive by mutableStateOf(false)
    var changes by mutableStateOf<Int?>(5)
    val done = mutableListOf<String>()

    var drafts by mutableStateOf(emptyMap<String, UnsentDraft>())

    /** Whose last line is kept current. */
    val followed = mutableSetOf<String>()

    private val actions =
        ChatsActions(
            onOpen = { room, message -> done += listOfNotNull("open ${room.id}", message).joinToString(" at ") },
            onNew = { done += "new" },
            onRefresh = { done += "refresh" },
            onSearch = {
                if (it != asked) done += "search $it"
                asked = it
            },
            onSearchAgain = { done += "search again" },
            follow = {
                followed += it
                try {
                    awaitCancellation()
                } finally {
                    followed -= it
                }
            },
        )
    private var asked = ""

    @Composable
    fun Page() {
        ChatsPage(
            workspace = ChatsSamples.WORKSPACE,
            state = state,
            search = search,
            connection = connection,
            now = ChatsSamples.NOW,
            actions = actions,
            onBack = { done += "back" },
            modifier = Modifier.fillMaxSize(),
            drafts = drafts,
        )
    }

    var isSwitching by mutableStateOf(false)
    var menu by mutableStateOf<ChatMenuPage?>(null)
    var mark by mutableStateOf<SessionMark?>(null)

    /** The session on screen, with both of its menus. */
    @Composable
    fun Session(content: (@Composable () -> Unit)? = null) {
        SessionFrame(
            title = SessionTitle(ChatsSamples.WORKSPACE, "zeros · ${state.current?.title}", mark),
            onBack = { done += "back" },
            onSessions = { isSwitching = true },
            onMore = { menu = ChatMenuPage.Chat },
            isCovered = isSwitching || menu != null,
            notice = content,
            field = { SessionSamples.Field(SessionSamples.behind(mark).stop) },
            over = {
                ChatsMenu(
                    isOpen = isSwitching,
                    state = state,
                    onClose = { isSwitching = false },
                    onOpen = { done += "open ${it.id}" },
                    onNew = { done += "new" },
                    onAll = { done += "all" },
                )
                ChatMenu(menu, { menu = it }, state, changes, canUnarchive, menuActions) {
                    ShareMenu(
                        onBack = { menu = ChatMenuPage.Chat },
                        onCopyConcise = { done += "copy" },
                        onCopyFull = {},
                        onCopyLink = null,
                        onShare = {},
                    )
                }
            },
        ) { SessionSamples.Chat(it, SessionSamples.behind(mark)) }
    }

    private val menuActions =
        ChatMenuActions(
            onNew = { done += "new" },
            onMessages = { done += "messages" },
            onChanges = { done += "changes" },
            onContext = { done += "context" },
            onTools = { done += "tools" },
            onRename = { done += "rename" },
            onMarkUnread = { done += "unread" },
            showsInBetween = true,
            onToggleInBetween = { done += "toggle" },
            onDetails = { done += "details" },
            onUnarchive = { done += "unarchive" },
            onClose = { done += "close" },
        )
}
