package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsEqualTo
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertLeftPositionInRootIsEqualTo
import androidx.compose.ui.test.assertTopPositionInRootIsEqualTo
import androidx.compose.ui.test.assertWidthIsAtLeast
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.AndroidComposeTestRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.pressBack
import build.zeros.android.session.above.HUGE_WORD
import build.zeros.android.session.above.assertHugeWordIsBroken
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.UnsentDraft
import build.zeros.core.home.Connection
import build.zeros.core.rooms.Room
import build.zeros.core.rooms.RoomHit
import build.zeros.core.rooms.RoomSearchState
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.RoomsState
import build.zeros.session.workspace.ChatMenuPage
import build.zeros.session.workspace.CloseQuestion
import build.zeros.session.workspace.RenameDialog
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

internal fun AndroidComposeTestRule<*, out ComponentActivity>.type(words: String) {
    onNode(hasSetTextAction()).performTextInput(words)
    waitForIdle()
}

/** What taps, Back, the keyboard and a screen reader do with the chats. */
@RunWith(AndroidJUnit4::class)
class ChatsTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage = ChatsStage(compose)
    private val chats = FakeChats()
    private val done get() = chats.done.toList().also { chats.done.clear() }

    private fun row(text: String): SemanticsNodeInteraction = compose.onNodeWithText(text)

    private fun tap(text: String) = row(text).performClick()

    private fun gone(text: String) = compose.onAllNodes(hasText(text)).assertCountEquals(0)

    /** In a menu the rows touch each other, so they are a little lower than a button by itself. */
    private fun SemanticsNodeInteraction.assertHasEnoughRoom() =
        assertHeightIsAtLeast(44.dp).assertWidthIsAtLeast(48.dp)

    private fun SemanticsNodeInteraction.assertSays(words: String) =
        assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, words))

    // The menu under the title.

    private fun showSwitching() {
        chats.isSwitching = true
        stage.show { chats.Session() }
    }

    @Test
    fun theMenuUnderTheTitleOpensAChat() {
        stage.show { chats.Session() }
        for (name in listOf("Snapshots on both phones", "New chat", "All chats", "Working rows")) {
            gone(name)
            tap(ChatsSamples.WORKSPACE)
            row(name).assertHasEnoughRoom()
            tap(name)
        }
        // The one on screen only closes the menu.
        gone("Working rows")
        assertEquals(listOf("open 2", "new", "all"), done)
    }

    @Test
    fun theMenuUnderTheTitleBeginsAtTheTitle() {
        showSwitching()
        val menu = compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "Chats"))
        // The end of the bar is at 100, and the menu covers the last 4 of it.
        menu.assertLeftPositionInRootIsEqualTo(48.dp).assertTopPositionInRootIsEqualTo(96.dp)
        compose.pressBack()
        menu.assertDoesNotExist()
        assertTrue(done.isEmpty())
    }

    @Test
    fun theMenuSaysWhatItsSignsShow() {
        showSwitching()
        row("Working rows").assertIsSelected().assertSays("On screen, Working")
        row("Snapshots on both phones").assertSays("Needs input")
        row("Easing on the desktop").assertSays("Done")
        row("Release note").assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.StateDescription))
    }

    @Test
    fun theMenuEndsAtASensibleNumber() {
        val many = List(30) { Room("$it", "Chat $it") }
        chats.state = chats.state.copy(open = many, current = many[20])
        showSwitching()
        row("Chat 0").assertIsDisplayed()
        row("Chat 20").assertIsSelected()
        gone("Chat 7")
        row("All chats").assertIsDisplayed()
    }

    @Test
    fun whoOnlyReadsCannotStartAChat() {
        chats.state = ChatsSamples.viewOnly
        showSwitching()
        gone("New chat")
        row("All chats").assertIsDisplayed()
    }

    // The page.

    @Test
    fun thePageReadsTheListAndFollowsItsRows() {
        stage.show { chats.Page() }
        compose.waitForIdle()
        assertEquals(listOf("refresh"), done)
        assertEquals(setOf("1", "2", "3", "4"), chats.followed)
        compose.onNodeWithContentDescription("6 closed chats").performClick()
        compose.waitForIdle()
        assertTrue("Names" in chats.followed)
    }

    @Test
    fun rowsOpenTheirChatAndSayWhatTheEyeSees() {
        stage.show { chats.Page() }
        row("Working rows").assertIsSelected().assertSays("On screen, Working")
        row(
            "Snapshots on both phones",
        ).assertSays("Needs input").assert(!hasText("4 minutes ago")).assert(hasText("Which size first?"))
        row("Release note").assert(hasText("1 day ago")).performClick()
        compose.onNodeWithContentDescription("New chat").performClick()
        compose.onNodeWithContentDescription("Back").performClick()
        assertEquals(listOf("refresh", "open 4", "new", "back"), done)
    }

    @Test
    fun anUnsentAttachmentNamesItsChatEvenWhenItIsCurrent() {
        val room = Room("draft", null, isNew = true)
        val photo = TileContent.File("sketch.png", "image/png", 1, "/")
        chats.state = chats.state.copy(open = listOf(room), current = room)
        chats.drafts = mapOf(room.id to UnsentDraft("", listOf(photo, photo)))
        stage.show { chats.Page() }
        row("2 pictures").assertSays("On screen, Unsent draft").assertIsSelected()
        gone("New chat")
    }

    @Test
    fun aWaitingChatWithoutAPreviewStillExplainsItsDot() {
        val room = Room("waiting", "Updates", state = RoomState.NeedsYou)
        chats.state = chats.state.copy(open = listOf(room), current = null)
        stage.show { chats.Page() }
        row("Updates").assert(hasText("Needs input")).assertSays("Needs input")
    }

    @Test
    fun aRowShowsWhatWaitsToBeSent() {
        val quiet = List(3) { Room("$it", "Chat $it", "Said last") }
        chats.state = chats.state.copy(open = quiet + ChatsSamples.easing, current = quiet[2])
        val photo = TileContent.File("sketch.png", "image/png", 1, "/")
        val quote = TileContent.Quote("m", "The curve\nhas four numbers.")
        chats.drafts =
            mapOf(
                "0" to UnsentDraft("Match this layout", emptyList()),
                "1" to UnsentDraft("", listOf(photo, photo, quote)),
                "2" to UnsentDraft("In the field", emptyList()),
                "3" to UnsentDraft("Below what is done", emptyList()),
            )
        stage.show { chats.Page() }
        row("Chat 0").assertSays("Unsent draft").assert(!hasText("Match this layout"))
        row("Chat 1").assertSays("Unsent draft").assert(!hasText("2 pictures, The curve has four numbers."))
        // The one on screen has its words in the field, and news come first.
        row("Chat 2").assertSays("On screen").assert(!hasText("Said last"))
        row("Easing on the desktop").assertSays("Done")
        gone("Below what is done")
        chats.drafts = emptyMap()
        row("Chat 0").assert(!hasText("Said last"))
        gone("Match this layout")
    }

    @Test
    fun theClosedOnesFoldAndStayAsTheyWere() {
        val restoration = StateRestorationTester(compose)
        restoration.setContent { chats.Page() }
        val heading = compose.onNodeWithContentDescription("6 closed chats")
        gone("Names")
        heading.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand)).performClick()
        row("Names").assertSays("Closed")
        restoration.emulateSavedInstanceStateRestore()
        heading.assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Collapse))
        tap("Names")
        assertTrue("open Names" in done)
        heading.performClick()
        gone("Names")
    }

    @Test
    fun withOnlyClosedOnesTheyAreOpen() {
        chats.state = chats.state.copy(open = emptyList(), current = null)
        stage.show { chats.Page() }
        row("Names").assertIsDisplayed()
    }

    @Test
    fun namesAreNeverEmpty() {
        val rooms = listOf(Room("a", null), Room("b", null, isNew = true))
        chats.state = chats.state.copy(open = rooms, current = rooms[1])
        stage.show { chats.Page() }
        row("Untitled chat").assertHeightIsAtLeast(48.dp)
        row("New chat").assertIsSelected()
        compose.waitForIdle()
        // Nobody can say anything about one that is only on this phone.
        assertEquals(setOf("a"), chats.followed)
    }

    @Test
    fun aListThatIsNotThereSaysWhy() {
        chats.state = RoomsState(failure = ChatsSamples.unreachable)
        stage.show { chats.Page() }
        row("Couldn’t load the chats").assertIsDisplayed()
        chats.connection = Connection.Offline
        row("You’re offline").assertIsDisplayed()
        tap("Try again")
        assertEquals(listOf("refresh", "refresh"), done)
        chats.state = RoomsState(open = emptyList())
        row("No chats yet").assertIsDisplayed()
    }

    @Test
    fun anOldListSaysSo() {
        chats.state = chats.state.copy(failure = ChatsSamples.unreachable)
        stage.show { chats.Page() }
        tap("Not up to date")
        assertEquals(listOf("refresh", "refresh"), done)
        chats.connection = Connection.Reconnecting
        row("Reconnecting…").assertIsDisplayed()
        chats.connection = Connection.Offline
        row("Offline").assertIsDisplayed()
        row("Working rows").assertIsDisplayed()
    }

    @Test
    fun aNewerChatShowsAtTheTop() {
        stage.show { chats.Page() }
        compose.waitForIdle()
        val many = List(40) { Room("n$it", "Newer $it") }
        chats.state = chats.state.copy(open = many + chats.state.open.orEmpty())
        row("Newer 0").assertIsDisplayed()
    }

    // The search.

    @Test
    fun theSearchShowsNamesAndMessages() {
        stage.show { chats.Page() }
        compose.type("puzzle")
        assertEquals(listOf("refresh", "search puzzle"), done)
        val old = ChatsSamples.closed[4]
        val hit = RoomHit(ChatsSamples.note, "m7", "The puzzle moves", ChatsSamples.NOW.minusHours(3).toInstant())
        chats.search = RoomSearchState("puzzle", listOf(old), listOf(hit))
        gone("Working rows")
        row("Old puzzle vectors").assertSays("Closed")
        row("Messages").assertIsDisplayed()
        row("The puzzle moves").assert(hasText("Release note")).assert(hasText("3 hours ago")).performClick()
        assertEquals(listOf("open 4 at m7"), done)
        compose.onNodeWithContentDescription("Clear").performClick()
        row("Working rows").assertIsDisplayed()
        assertEquals(listOf("search "), done)
    }

    @Test
    fun theSameChatCanBeFoundByNameAndByMessage() {
        stage.show { chats.Page() }
        compose.type("rows")
        val hit = RoomHit(ChatsSamples.rows, "m", "The rows move", ChatsSamples.NOW.toInstant())
        chats.search = RoomSearchState("rows", listOf(ChatsSamples.rows), listOf(hit))
        compose.onAllNodes(hasText("Working rows")).assertCountEquals(2)
    }

    @Test
    fun nothingFoundIsSaidOnlyOnceItIsSure() {
        stage.show { chats.Page() }
        compose.type("abc")
        chats.search = RoomSearchState("abc", isSearching = true)
        gone("No results for “abc”")
        chats.search = RoomSearchState("abc")
        row("No results for “abc”").assertIsDisplayed()
    }

    @Test
    fun nothingFoundIsSaidHoweverTheWordsAreSpaced() {
        stage.show { chats.Page() }
        compose.type(" abc  def ")
        chats.search = RoomSearchState("abc def")
        row("No results for “abc def”").assertIsDisplayed()
    }

    @Test
    fun whatLoadsIsNamedForAScreenReader() {
        val list = chats.state
        chats.state = RoomsState(isLoading = true)
        stage.show { chats.Page() }
        val loading = compose.onNodeWithContentDescription("Loading the chats")
        loading.assertIsDisplayed()
        chats.state = list
        loading.assertDoesNotExist()

        compose.type("abc")
        chats.search = RoomSearchState("abc", isSearching = true)
        val searching = compose.onNodeWithContentDescription("Searching the messages")
        searching.assertIsDisplayed()
        chats.search = RoomSearchState("abc")
        searching.assertDoesNotExist()
    }

    @Test
    fun aSearchThatFailedKeepsTheNames() {
        stage.show { chats.Page() }
        compose.type("rows")
        chats.search = RoomSearchState("rows", listOf(ChatsSamples.rows), failure = ChatsSamples.unreachable)
        row("Working rows").assertIsDisplayed()
        row("Couldn’t search the messages").assertIsDisplayed()
        tap("Try again")
        assertTrue("search again" in done)
        chats.connection = Connection.Offline
        row("Messages can’t be searched offline").assertIsDisplayed()
    }

    // The menu of the chat.

    private fun showMenu() {
        chats.menu = ChatMenuPage.Chat
        stage.show { chats.Session() }
    }

    @Test
    fun theMenuOfTheChatDoesWhatItSays() {
        stage.show { chats.Session() }
        val rows =
            listOf(
                "New chat",
                "Your messages",
                "Changes, 5",
                "Context and limits",
                "Connected tools",
                "Rename",
                "Mark as unread",
                "Workspace details",
                "Close chat",
            )
        for (name in rows) {
            gone(name)
            compose.onNodeWithContentDescription("More").performClick()
            gone("Unarchive")
            row(name).assertHasEnoughRoom()
            tap(name)
        }
        val expected = listOf("new", "messages", "changes", "context", "tools", "rename", "unread", "details", "close")
        assertEquals(expected, done)
    }

    @Test
    fun copyOrShareIsAPageOfTheMenu() {
        showMenu()
        tap("Copy or share")
        gone("Rename")
        compose.pressBack()
        row("Rename").assertIsDisplayed()
        tap("Copy or share")
        compose.pressBack()
        compose.pressBack()
        assertEquals(null, chats.menu)
        assertTrue(done.isEmpty())
    }

    @Test
    fun theMenuLeavesOutWhatThePersonCannotDo() {
        chats.state = ChatsSamples.viewOnly
        chats.canUnarchive = true
        chats.changes = 0
        showMenu()
        listOf("New chat", "Rename", "Mark as unread", "Close chat").forEach { gone(it) }
        listOf("Your messages", "Changes", "Copy or share", "Workspace details").forEach { row(it).assertIsDisplayed() }
        tap("Unarchive")
        assertEquals(listOf("unarchive"), done)
    }

    @Test
    fun theMenuFitsTheChat() {
        showMenu()
        chats.state = chats.state.copy(current = ChatsSamples.easing)
        gone("Mark as unread")
        chats.state = chats.state.copy(current = ChatsSamples.closed.first())
        listOf("Mark as unread", "Close chat").forEach { gone(it) }
        row("Rename").assertIsDisplayed()
        chats.state = chats.state.copy(current = Room("n", null, isNew = true))
        listOf("Your messages", "Mark as unread", "Copy or share").forEach { gone(it) }
        row("Close chat").assertIsDisplayed()
    }

    // The two dialogs.

    @Test
    fun renamingReplacesTheOldName() {
        val names = mutableListOf<String>()
        stage.show { RenameDialog(ChatsSamples.rows, { names += it }, { names += "cancel" }) }
        val field = compose.onNode(hasSetTextAction())
        field.assertIsFocused()
        row("Save").assertIsNotEnabled()
        field.performTextInput("  ")
        row("Save").assertIsNotEnabled()
        field.performTextInput("Rows that move ")
        row("Save").assertIsEnabled().performClick()
        field.performImeAction()
        tap("Cancel")
        assertEquals(listOf("Rows that move", "Rows that move", "cancel"), names)
    }

    @Test
    fun aNameHasAnEnd() {
        val names = mutableListOf<String>()
        stage.show { RenameDialog(Room("a", null), { names += it }, {}) }
        compose.onNode(hasSetTextAction()).performTextInput("x".repeat(119) + "😀")
        tap("Save")
        assertEquals(listOf("x".repeat(119)), names)
    }

    @Test
    fun backCancelsBothDialogs() {
        var cancelled = 0
        stage.show { CloseQuestion(ChatsSamples.rows, {}, { cancelled++ }) }
        row("Closing “Working rows” ends its current turn.").assertIsDisplayed()
        compose.pressBack(dialog = compose.onNode(isDialog()))
        assertEquals(1, cancelled)
    }

    @Test
    fun whatIsNotSentIsDeletedOnlyWithAYes() {
        val answers = mutableListOf<String>()
        var unsent by mutableIntStateOf(1)
        stage.show {
            CloseQuestion(ChatsSamples.rows, { answers += "close" }, { answers += "cancel" }, unsent = unsent)
        }
        val heading = SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)
        row("1 message isn’t sent yet. Delete it and close?").assert(heading)
        row("This chat is only on this phone.").assertIsDisplayed()
        unsent = 2
        row("2 messages aren’t sent yet. Delete them and close?").assertIsDisplayed()
        tap("Cancel")
        tap("Delete and close")
        assertEquals(listOf("cancel", "close"), answers)
    }

    // For every finger and every screen reader.

    private fun assertRoomForAFinger() {
        compose.waitForIdle()
        val buttons = compose.onAllNodes(hasClickAction()).fetchSemanticsNodes()
        assertTrue(buttons.isNotEmpty())
        val least = with(compose.density) { 48.dp.toPx() } - 1f
        val small = buttons.filter { it.touchBoundsInRoot.run { minOf(width, height) } < least }
        assertEquals(emptyList<String>(), small.map { "${it.config}" })
    }

    @Test
    fun everyButtonHasRoomForAFinger() {
        var dialog by mutableStateOf<(@Composable () -> Unit)?>(null)
        stage.show {
            chats.Page()
            dialog?.invoke()
        }
        assertRoomForAFinger()
        compose.type("rows")
        chats.search = RoomSearchState("rows", listOf(ChatsSamples.rows), failure = ChatsSamples.unreachable)
        assertRoomForAFinger()
        dialog = { RenameDialog(ChatsSamples.rows, {}, {}) }
        assertRoomForAFinger()
        dialog = { CloseQuestion(ChatsSamples.rows, {}, {}) }
        assertRoomForAFinger()
        dialog = { CloseQuestion(ChatsSamples.rows, {}, {}, unsent = 2) }
        assertRoomForAFinger()
    }

    @Test
    fun headingsAreHeadings() {
        val heading = SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)
        stage.show {
            chats.Page()
            CloseQuestion(ChatsSamples.rows, {}, {})
        }
        row("Chats").assert(heading)
        compose.onNodeWithContentDescription("6 closed chats").assert(heading)
        row("An agent is still working. Stop it and close?").assert(heading)
    }

    // Large text.

    @Test
    fun inLargeTextTheMenuStandsBelowTheWholeTitle() {
        stage.fontScale = 2f
        stage.show { chats.Session() }
        val place = compose.onNodeWithText("zeros · Working rows", useUnmergedTree = true)
        val end = place.getUnclippedBoundsInRoot().bottom
        tap(ChatsSamples.WORKSPACE)
        val menu = compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "Chats"))
        menu.getUnclippedBoundsInRoot().top.assertIsEqualTo(end, "the top of the menu", tolerance = 1.dp)
    }

    @Test
    fun largeTextAndLongNamesStayReadable() {
        stage.fontScale = 2f
        val long =
            ChatsSamples.rows.copy(
                title = ChatsSamples.longName,
                line = ChatsSamples.longName,
                state = RoomState.NeedsYou,
            )
        chats.state = chats.state.copy(open = listOf(long, ChatsSamples.note), current = long)
        stage.show { chats.Page() }
        // It takes as many lines as it needs, so nothing is cut.
        compose.onAllNodes(hasText(ChatsSamples.longName))[0].assertIsDisplayed().assertHeightIsAtLeast(200.dp)
        compose.onNodeWithContentDescription("New chat").performClick()
    }

    private val huge = Room("huge", HUGE_WORD)

    @Test
    fun aHugeWordInANameIsBrokenInTheMenu() {
        chats.state = chats.state.copy(open = listOf(ChatsSamples.rows, huge), current = ChatsSamples.rows)
        showSwitching()
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun aHugeWordInANameIsBrokenOnThePage() {
        chats.state = chats.state.copy(open = listOf(huge), current = null)
        stage.show { chats.Page() }
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun aHugeWordInANameIsBrokenInTheQuestion() {
        stage.show { CloseQuestion(huge, {}, {}) }
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun workingChatsOmitTheTimeAndPreview() {
        val working = ChatsSamples.rows
        chats.state = chats.state.copy(open = listOf(working))
        stage.show { chats.Page() }
        row("Working rows").assert(!hasText("now")).assert(!hasText(working.line!!))
        compose.runOnIdle { chats.state = chats.state.copy(open = listOf(working.copy(state = RoomState.NeedsYou))) }
        row("Working rows").assert(!hasText("12 minutes ago"))
    }
}
