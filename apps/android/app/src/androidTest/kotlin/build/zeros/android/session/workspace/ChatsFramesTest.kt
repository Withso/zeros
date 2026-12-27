package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.core.composer.UnsentDraft
import build.zeros.core.home.Connection
import build.zeros.core.rooms.RoomHit
import build.zeros.core.rooms.RoomSearchState
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.RoomsState
import build.zeros.design.ZerosPill
import build.zeros.session.SessionMark
import build.zeros.session.workspace.ChatMenuPage
import build.zeros.session.workspace.CloseQuestion
import build.zeros.session.workspace.RenameDialog
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** Draws the frames of the design that show the chats, and beside them what no frame shows. */
@RunWith(AndroidJUnit4::class)
class ChatsFramesTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val language = DetailsLanguage(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(language)

    private val stage = ChatsStage(compose)
    private val chats = FakeChats()

    /** Without a finger, so its light doesn't stay on the picture. */
    private fun showClosed() =
        compose.onNodeWithContentDescription("6 closed chats").performSemanticsAction(SemanticsActions.Expand)

    @Test
    fun switchingChats() {
        chats.mark = SessionMark.NeedsYou
        chats.isSwitching = true
        stage.show { chats.Session() }
        stage.save("137")
    }

    @Test
    fun allChats() {
        stage.show { chats.Page() }
        stage.save("138")
        showClosed()
        stage.save("139")
    }

    /** A frame of the message field. */
    @Test
    fun aChatWithAnUnsentDraft() {
        val easing = ChatsSamples.easing.copy(state = RoomState.Read)
        val open = listOf(ChatsSamples.rows, easing, ChatsSamples.snapshots, ChatsSamples.note)
        chats.state = chats.state.copy(open = open, closed = emptyList())
        chats.drafts = mapOf(easing.id to UnsentDraft("Match this layout, and keep our colours", emptyList()))
        stage.show { chats.Page() }
        Screenshots.save(compose.pictureWithDialogs(), "composer-007")
    }

    @Test
    fun theMenu() {
        chats.menu = ChatMenuPage.Chat
        stage.show { chats.Session() }
        stage.save("140")
        chats.state = ChatsSamples.viewOnly
        chats.canUnarchive = true
        stage.save("140-archived")
    }

    @Test
    fun renaming() {
        stage.show(keyboard = 281.dp) {
            chats.Session()
            RenameDialog(ChatsSamples.rows, {}, {})
        }
        compose
            .onNode(
                hasSetTextAction() and hasAnyAncestor(isDialog()),
            ).performTextInput("Working rows on both phones")
        compose.waitForIdle()
        stage.save("141")
    }

    @Test
    fun aClosedChat() {
        chats.state = chats.state.copy(current = ChatsSamples.easing)
        stage.show { chats.Session { ZerosPill("Chat closed", action = "Undo") {} } }
        stage.save("142")
    }

    @Test
    fun closingWhatStillWorks() {
        stage.show {
            chats.Session()
            CloseQuestion(ChatsSamples.rows, {}, {})
        }
        stage.save("142-question")
    }

    @Test
    fun closingWhatIsNotSent() {
        stage.show {
            chats.Session()
            CloseQuestion(ChatsSamples.rows, {}, {}, unsent = 1)
        }
        stage.save("142-unsent")
    }

    @Test
    fun dialogsInLargeText() {
        language.use(fontScale = 2f)
        stage.fontScale = 2f
        var isRenaming by mutableStateOf(true)
        stage.show {
            chats.Session()
            if (isRenaming) {
                RenameDialog(ChatsSamples.snapshots, {}, {})
            } else {
                CloseQuestion(ChatsSamples.snapshots, {}, {})
            }
        }
        stage.save("141-large")
        isRenaming = false
        stage.save("142-question-large")
    }

    @Test
    fun menusInLargeText() {
        stage.fontScale = 2f
        chats.isSwitching = true
        stage.show { chats.Session() }
        stage.save("137-large")
        chats.isSwitching = false
        chats.menu = ChatMenuPage.Chat
        stage.save("140-large")
    }

    @Test
    fun whatNoFrameShows() {
        stage.show { chats.Page() }
        chats.connection = Connection.Offline
        stage.save("138-offline")
        chats.connection = Connection.Live
        chats.state = RoomsState(isLoading = true)
        stage.save("138-loading")
        chats.state = RoomsState(open = emptyList())
        stage.save("138-empty")
    }

    @Test
    fun searching() {
        stage.show { chats.Page() }
        compose.type("rows")
        val hit = RoomHit(ChatsSamples.note, "m", "Working rows now move like on the Mac.", ChatsSamples.easing.at!!)
        val old = RoomHit(ChatsSamples.closed.first(), "n", "…as a film the rows were heavy", ChatsSamples.note.at!!)
        chats.search = RoomSearchState("rows", listOf(ChatsSamples.rows), listOf(hit, old))
        stage.save("138-search")
        chats.search = RoomSearchState("rows")
        stage.save("138-nothing")
    }

    @Test
    fun largeText() {
        stage.fontScale = 2f
        stage.show { chats.Page() }
        stage.save("138-large")
    }

    @Test
    fun fromRightToLeft() {
        var isMenu by mutableStateOf(false)
        stage.show {
            CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Rtl) {
                if (isMenu) chats.Session() else chats.Page()
            }
        }
        showClosed()
        stage.save("139-rtl")
        isMenu = true
        chats.isSwitching = true
        stage.save("137-rtl")
    }
}
