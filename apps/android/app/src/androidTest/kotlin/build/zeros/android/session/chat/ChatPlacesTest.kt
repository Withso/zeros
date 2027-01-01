package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.chat.ChatSamples.asked
import build.zeros.android.session.chat.ChatSamples.end
import build.zeros.android.session.chat.ChatSamples.messages
import build.zeros.android.session.chat.ChatSamples.said
import build.zeros.android.session.chat.ChatSamples.turning
import build.zeros.android.session.chat.ChatSamples.turns
import build.zeros.android.session.workspace.ChangesSamples
import build.zeros.android.useAppWindow
import build.zeros.core.changes.ChangedFiles
import build.zeros.core.changes.TurnChanges
import build.zeros.core.turns.Activity
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Group
import build.zeros.core.turns.Turning
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.ChatSources
import build.zeros.session.chat.OpenedChat
import build.zeros.session.chat.rememberOpenedChat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** What other parts of the app can put into a chat, and the places in it that they can show. */
@RunWith(AndroidJUnit4::class)
class ChatPlacesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val screens = StateRestorationTester(compose)
    private lateinit var opened: OpenedChat
    private var state: ChatContentState by mutableStateOf(ChatContentState.Loading)
    private var files by mutableStateOf<ChangedFiles?>(ChangesSamples.files)

    private fun changes(id: String) = files?.let { TurnChanges("chat", id, it) }

    private var pages = 0
    private var isOffline = false

    /** What the messages leave free below the title. A notice needs more. */
    private var controls by mutableStateOf(0.dp)
    private var room by mutableStateOf(4.dp)
    private var next = { page: Int -> page(from = OLDEST - PAGE * (page + 1)) }

    /** Has [OLDEST] turns, of which the newest ones are here already. */
    private val sources =
        object : ChatSources by EmptyWorkspace {
            override suspend fun loadOlder(): Boolean {
                pages++
                if (isOffline || pages > MOST) return false
                state = next(pages)
                return true
            }
        }

    private fun page(from: Int) = messages(*turns(OLDEST - from, from).toTypedArray()).copy(hasOlder = from > 0)

    private fun show(state: ChatContentState) {
        this.state = state
        compose.useAppWindow()
        val requests = FakeChat()
        val clock = { ChatSamples.NOW }
        screens.setContent {
            ZerosTheme {
                opened = rememberOpenedChat("chat", sources, requests, clock)
                opened.state = this.state
                // Android redraws a stretched end for as long as a finger holds it, so the screen would never be still.
                CompositionLocalProvider(LocalOverscrollFactory provides null) {
                    ChatScreens(opened, "A chat", asleep = {}, changes = { changes(it) }) {
                        ChatMessages(opened, PaddingValues(top = room, bottom = controls), changes = { changes(it) })
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private val list get() = compose.onNode(hasScrollToIndexAction())

    private fun goTo(id: String) {
        compose.runOnIdle { opened.goTo(id) }
        compose.waitForIdle()
    }

    private fun top(text: String) =
        compose
            .onNodeWithText(text)
            .getUnclippedBoundsInRoot()
            .top.value

    @Test
    fun aMessageIsShownAtTheTop() {
        show(page(from = OLDEST - PAGE))
        val message = "question ${OLDEST - PAGE / 2}"
        goTo(message)
        compose.onNodeWithText(message).assertIsDisplayed()
        assertTrue("${top(message)}", top(message) < 40)
        assertEquals(0, pages)
        // The same once more, after the person went somewhere else.
        goTo("question ${OLDEST - 1}")
        goTo(message)
        assertTrue("${top(message)}", top(message) < 40)
    }

    @Test
    fun aMessageThatIsNotHereYetIsLoadedFirst() {
        show(page(from = OLDEST - PAGE))
        val message = "question ${OLDEST - PAGE * 3 + 10}"
        goTo(message)
        compose.onNodeWithText(message).assertIsDisplayed()
        assertTrue("${top(message)}", top(message) < 40)
        assertEquals(2, pages)
    }

    @Test
    fun aMessageThatIsGoneMovesNothing() {
        show(messages(*turns(PAGE).toTypedArray()))
        goTo("nobody wrote this")
        compose.onNodeWithText("question ${PAGE - 1}").assertIsDisplayed()
        assertEquals(0, pages)
    }

    @Test
    fun aMessageThatMayBeAmongTheNewsIsWaitedFor() {
        val saved = messages(*turns(PAGE).toTypedArray()).copy(isGettingNews = true)
        show(saved)
        goTo("question ${PAGE + 5}")
        state = messages(*turns(PAGE * 2).toTypedArray())
        compose.waitForIdle()
        // The loader was above it.
        assertTrue("${top("question ${PAGE + 5}")}", top("question ${PAGE + 5}") < 80)
    }

    @Test
    fun olderMessagesThatShowNothingAreFollowedByMore() {
        val shown = page(from = OLDEST - PAGE)
        next = { page -> if (page < 3) shown.copy(oldest = "hidden $page") else page(from = OLDEST - PAGE * 2) }
        show(shown.copy(oldest = "first"))
        list.performScrollToIndex(0)
        compose.waitForIdle()
        compose.waitUntil(5_000) { pages >= 3 }
    }

    @Test
    fun aFingerAtTheEndKeepsItsLinesWhenSomethingNewComes() {
        show(page(from = OLDEST - PAGE))
        // Now the list doesn't begin with the first line that is here.
        list.performScrollToIndex(60)
        state = page(from = 0)
        compose.waitForIdle()
        compose.onNodeWithContentDescription(TO_THE_END).performClick()
        compose.waitForIdle()
        list.performTouchInput {
            down(center)
            repeat(4) { moveBy(Offset(0f, -30f)) }
        }
        val before = top("question ${OLDEST - 1}")
        state = messages(*turns(OLDEST).toTypedArray(), said("One more answer.", id = "more"))
        compose.waitForIdle()
        assertEquals(before, top("question ${OLDEST - 1}"), 1f)
        list.performTouchInput { up() }
        compose.waitForIdle()
        assertEquals(before, top("question ${OLDEST - 1}"), 1f)
    }

    @Test
    fun aVisibleMessageDoesNotExposeItsCoveredFoldButton() {
        controls = 140.dp
        val words = (1..10).joinToString("\n") { "Line $it" }
        show(messages(*turns(PAGE).toTypedArray(), asked(words)))
        val button = compose.onNodeWithText("Show more")
        button.assertIsDisplayed()
        list.performSemanticsAction(SemanticsActions.ScrollBy) { check(it(0f, -90 * compose.density.density)) }
        val message = compose.onNodeWithText("Line 1", substring = true)
        message.assertIsDisplayed()
        button.assertDoesNotExist()
        list.performSemanticsAction(SemanticsActions.ScrollBy) { check(it(0f, 90 * compose.density.density)) }
        button.assertIsDisplayed().performClick()
        // Expanding keeps the reading place. Scroll through the newly revealed lines to reach the end.
        list.performTouchInput { swipeUp(startY = centerY, endY = height * .1f) }
        val fold = compose.onNodeWithText("Show less").assertIsDisplayed()
        val edge = list.getUnclippedBoundsInRoot().bottom - controls
        assertTrue(fold.getUnclippedBoundsInRoot().bottom <= edge)
        fold.performTouchInput { click() }
        button.assertIsDisplayed()
    }

    @Test
    fun controlsMoveTheEndButKeepTheLineBeingRead() {
        show(messages(*turns(PAGE).toTypedArray()))
        val last = "question ${PAGE - 1}"
        val end = top(last)
        controls = 100.dp
        assertEquals(end - 100, top(last), 1f)
        controls = 40.dp
        assertEquals(end - 40, top(last), 1f)
        goTo("question 10")
        val anchor = top("question 10")
        val height = list.getUnclippedBoundsInRoot().bottom.value
        val hidden =
            (11 until PAGE).map { "question $it" }.first {
                val node = compose.onAllNodes(hasText(it)).fetchSemanticsNodes().singleOrNull()
                node != null && node.layoutInfo.isPlaced && top(it) in (height - 200)..(height - 32)
            }
        controls = 220.dp
        assertEquals(anchor, top("question 10"), 1f)
        compose.onNodeWithText(hidden).assertDoesNotExist()
        controls = 0.dp
        assertEquals(anchor, top("question 10"), 1f)
        compose.onNodeWithText(hidden).assertIsDisplayed()
        compose.onNodeWithContentDescription(TO_THE_END).performClick()
        assertEquals(end, top(last), 1f)
    }

    @Test
    fun aNoticeMovesOnlyTheBeginning() {
        show(messages(*turns(PAGE).toTypedArray()))
        val end = top("question ${PAGE - 1}")
        room = 48.dp
        assertEquals("at the end", end, top("question ${PAGE - 1}"), 1f)
        goTo("question 10")
        list.performTouchInput {
            down(center)
            repeat(2) { moveBy(Offset(0f, 60f)) }
            advanceEventTime(1_000)
            up()
        }
        val middle = top("question 10")
        room = 4.dp
        assertEquals("in the middle, without it", middle, top("question 10"), 1f)
        room = 48.dp
        assertEquals("in the middle, with it", middle, top("question 10"), 1f)
        list.performScrollToIndex(0)
        val beginning = top("question 0")
        room = 4.dp
        assertEquals("at the beginning", beginning - 44, top("question 0"), 1f)
    }

    @Test
    fun aMessageThatCantBeLoadedMovesNothingLater() {
        pages = MOST
        show(page(from = OLDEST - PAGE))
        goTo("question 0")
        val reads = pages
        state = page(from = 0)
        compose.waitForIdle()
        compose.onNodeWithText("question ${OLDEST - 1}").assertIsDisplayed()
        assertEquals(reads, pages)
    }

    @Test
    fun aMessageIsLoadedAfterAPageThatDidNotCome() {
        isOffline = true
        show(page(from = OLDEST - PAGE))
        list.performScrollToIndex(0)
        compose.waitForIdle()
        assertEquals(1, pages)
        pages = 0
        isOffline = false
        val message = "question ${OLDEST - PAGE - 10}"
        goTo(message)
        compose.onNodeWithText(message).assertIsDisplayed()
    }

    @Test
    fun aFingerThatHoldsTheListKeepsItsPlace() {
        show(page(from = OLDEST - PAGE).copy(isLoadingOlder = true))
        goTo("question 0")
        list.performTouchInput {
            down(center)
            repeat(2) { moveBy(Offset(0f, 60f)) }
        }
        state = page(from = 0)
        compose.waitForIdle()
        list.performTouchInput { up() }
        compose.mainClock.advanceTimeBy(60_000)
        compose.onNodeWithText("question 0").assertDoesNotExist()
        // What comes later moves nothing either.
        val items = turns(OLDEST) + said("One more answer.", id = "more")
        state = messages(*items.toTypedArray())
        compose.waitForIdle()
        compose.onNodeWithText("question 0").assertDoesNotExist()
    }

    @Test
    fun theWayToTheEndEndsThereWhileAnAnswerGrows() {
        var lines = LINES
        show(growing(lines))
        for (moment in 50L..1_500L step 50) {
            list.performSemanticsAction(SemanticsActions.ScrollBy) { check(it(0f, -3_000 * compose.density.density)) }
            compose.mainClock.autoAdvance = false
            compose.mainClock.advanceTimeBy(500)
            compose.onNodeWithContentDescription(TO_THE_END).performClick()
            compose.mainClock.advanceTimeBy(moment)
            lines += 3
            compose.runOnUiThread { state = growing(lines) }
            compose.mainClock.advanceTimeBy(3_000)
            compose.mainClock.autoAdvance = true
            compose.onNodeWithContentDescription(TO_THE_END).assertDoesNotExist()
            compose.onNodeWithContentDescription("New activity").assertDoesNotExist()
        }
    }

    private fun growing(lines: Int) = messages(*turns(PAGE).toTypedArray(), said(LINE.repeat(lines), id = "new"))

    /** The person reads these turns, and then the chat is another one. */
    private fun read(
        first: Int,
        next: List<ChatItem>,
    ) {
        show(messages(*turns(PAGE, from = OLDEST).toTypedArray()))
        list.performScrollToIndex(1 + 3 * (first - OLDEST))
        compose.onNodeWithText("question $first").assertIsDisplayed()
        state = messages(*next.toTypedArray())
        compose.waitForIdle()
    }

    @Test
    fun theLineAboveTakesThePlaceOfWhatIsGone() {
        read(first = OLDEST + 20, next = turns(OLDEST + 18) + turns(PAGE, from = OLDEST + 30))
        val above = "answer ${OLDEST + 17}."
        val place =
            compose
                .onNodeWithText(above, substring = true)
                .assertIsDisplayed()
                .getUnclippedBoundsInRoot()
                .top
        assertTrue("$place", place.value < 40)
        compose.onNodeWithText("question ${OLDEST + 30}").assertIsDisplayed()
        compose.onNodeWithContentDescription(TO_THE_END).assertDoesNotExist()
        compose.onNodeWithContentDescription("New activity").assertIsDisplayed()
    }

    @Test
    fun theLineBelowTakesThePlaceOfWhatIsGoneWithAllAboveIt() {
        read(first = OLDEST + 20, next = turns(PAGE, from = OLDEST + 30))
        val below = "question ${OLDEST + 30}"
        compose.onNodeWithText(below).assertIsDisplayed()
        assertTrue("${top(below)}", top(below) < 40)
    }

    @Test
    fun aChatOfWhichNothingIsLeftIsFollowedAtItsEnd() {
        val next = turns(PAGE, from = 0)
        read(first = OLDEST + 20, next = next)
        compose.onNodeWithText("question ${PAGE - 1}").assertIsDisplayed()
        compose.onNodeWithContentDescription(TO_THE_END).assertDoesNotExist()
        compose.onNodeWithContentDescription("New activity").assertDoesNotExist()
        state = messages(*next.toTypedArray(), said(LINE.repeat(LINES), id = "long"), said("The newest."))
        compose.onNodeWithText("The newest.").assertIsDisplayed()
    }

    @Test
    fun aStepLeadsToItsGroup() {
        val step = SheetSamples.tests
        val group = ChatSamples.group(Activity.Ran to 7, id = "the group").copy(steps = listOf(step))
        show(messages(asked("first"), group, *turns(PAGE).toTypedArray()))
        goTo(step.id)
        compose.onNodeWithText("Ran 7 commands").assertIsDisplayed()
    }

    @Test
    fun earlierChangesHaveNormalSpacingAndOnlyTheLatestAnswerHasButtons() {
        val first = said("Done.")
        val latest = said("Checked.")
        val changes = end(first).copy(hasChanges = true)
        show(messages(asked("Change it"), first, changes, asked("Check it"), latest, end(latest)))
        compose.onNodeWithText("files changed", substring = true).assertDoesNotExist()
        val before = compose.onNodeWithText(first.text).getUnclippedBoundsInRoot()
        val after = compose.onNodeWithText(latest.text).getUnclippedBoundsInRoot()
        val question = compose.onNodeWithText("Check it").getUnclippedBoundsInRoot()
        val gap = question.top - before.bottom
        assertTrue(gap > 0.dp)
        assertEquals((after.top - question.bottom).value, gap.value, 1f)
        for (label in listOf("Copy", "Share")) {
            val button = compose.onNodeWithContentDescription(label).assertIsDisplayed()
            assertTrue(button.getUnclippedBoundsInRoot().top >= after.bottom)
        }
    }

    @Test
    fun loadingFilesKeepsTheOriginalCountsAndOmitsUnknownTotals() {
        val group = ChatSamples.group(Activity.Ran to 3).copy(changedTurn = "turn")
        files = null
        show(messages(asked("change it"), group))
        compose.onNodeWithText("Ran 3 commands").assertIsDisplayed()
        val file = ChangesSamples.file("notes.kt", additions = null, deletions = null)
        files = ChangedFiles(listOf(file))
        compose.onNodeWithText("Edited 1 file").assertIsDisplayed()
        compose.onNodeWithText("+0", substring = true).assertDoesNotExist()
        compose.onNodeWithText("−0", substring = true).assertDoesNotExist()
        files = ChangedFiles(listOf(file.copy(additions = 7)))
        compose.onNode(hasText("Edited 1 file") and hasText("+7")).assertIsDisplayed()
        compose.onNodeWithText("−0", substring = true).assertDoesNotExist()
    }

    @Test
    fun aRestoredSheetFindsItsTurnBeyondTheSavedTail() {
        val group = Group("files-turn", emptyList(), emptyList(), changedTurn = "turn")
        val first = "ActivityLead.swift"
        show(messages(group))
        compose.onNodeWithText("Edited 5 files").performClick()
        compose.onNodeWithText(first).assertIsDisplayed()
        state = ChatContentState.Loading
        screens.emulateSavedInstanceStateRestore()
        val tail = turns(PAGE).toTypedArray()
        next = { messages(group, *tail) }
        state = messages(*tail).copy(hasOlder = true)
        compose.waitForIdle()
        compose.onNodeWithText(first).assertIsDisplayed()
        assertEquals(1, pages)
        state = messages(*tail)
        compose.onNodeWithText(first).assertDoesNotExist()
    }

    @Test
    fun anOpenSheetKeepsFilesInPlaceAsOlderStepsArrive() {
        val group = Group("files-turn", emptyList(), emptyList(), changedTurn = "turn")
        val answer = said("Done.")
        show(messages(group, answer, end(answer)))
        compose.onNodeWithText("Edited 5 files").performClick()
        val first = "ActivityLead.swift"
        compose.onNodeWithText(first).assertIsDisplayed()
        val start = top(first)
        val steps = List(30) { SheetSamples.tests.copy(id = "step-$it") }
        state = messages(asked("change it"), group.copy(steps = steps), answer, end(answer))
        compose.onNodeWithText(first).assertIsDisplayed()
        assertEquals(start, top(first))
    }

    @Test
    fun turnFilesStandAboveTheAnswerAndOnlyTheNewestAnswerHasButtons() {
        val answer = said("Done.")
        val changed = end(answer).copy(hasChanges = true)
        val files = ChatSamples.group(Activity.Ran to 1).copy(changedTurn = "turn")
        val items = arrayOf<ChatItem>(asked("change it"), files, answer, changed, turning(Turning.Change.Merged(412)))
        show(messages(*items))
        val button =
            compose
                .onNodeWithContentDescription("Copy")
                .getUnclippedBoundsInRoot()
                .top.value
        assertTrue(top("Edited 5 files") < top("Done.") && top("Done.") < button)
        assertTrue(button < top("Pull request #412 merged"))

        state = messages(asked("change it"), answer, end(answer))
        compose.onNodeWithText("Edited 5 files").assertDoesNotExist()
        // Without words there is nothing to copy, but still something to see.
        state = messages(asked("change it"), files, changed.copy(answer = ""))
        compose.onNodeWithText("Edited 5 files").assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy").assertDoesNotExist()
    }

    private companion object {
        const val OLDEST = 200
        const val PAGE = 40
        const val MOST = 4
        const val LINES = 60
        const val LINE = "One more line of an answer that is written now. "
        const val TO_THE_END = "Go to the newest message"
    }
}
