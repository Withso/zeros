package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.test.withKeyDown
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.pressBack
import build.zeros.android.session.above.HUGE_WORD
import build.zeros.android.session.chat.ChatSamples.asked
import build.zeros.android.session.chat.ChatSamples.end
import build.zeros.android.session.chat.ChatSamples.group
import build.zeros.android.session.chat.ChatSamples.messages
import build.zeros.android.session.chat.ChatSamples.said
import build.zeros.android.session.chat.ChatSamples.step
import build.zeros.android.session.chat.ChatSamples.turning
import build.zeros.android.session.chat.ChatSamples.turns
import build.zeros.android.session.chat.ChatSamples.working
import build.zeros.android.useAppWindow
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Author
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Now
import build.zeros.core.turns.Said
import build.zeros.core.turns.Step
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Unreadable
import build.zeros.design.ZerosColors
import build.zeros.session.chat.ChatContentState
import build.zeros.session.chat.ChatContentState.Nothing.Why
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ChatContentTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val screens = StateRestorationTester(compose)
    private val chat = FakeChat()
    private val clipboard = FakeClipboard()
    private var width by mutableStateOf(412.dp)
    private var bottom by mutableStateOf(78.dp)
    private var fontScale by mutableStateOf(1f)

    private val vibrations = mutableListOf<HapticFeedbackType>()
    private val vibration =
        object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                vibrations += hapticFeedbackType
            }
        }

    private fun show(state: ChatContentState) {
        chat.state = state
        compose.useAppWindow()
        screens.setContent {
            CompositionLocalProvider(
                LocalDensity provides Density(LocalDensity.current.density, fontScale),
                LocalHapticFeedback provides vibration,
                LocalClipboard provides clipboard,
            ) {
                Box(Modifier.fillMaxSize().background(ZerosColors.bg1)) {
                    chat.Content(Modifier.padding(top = 100.dp, end = 412.dp - width, bottom = bottom))
                    chat.Menu()
                }
            }
        }
        compose.waitForIdle()
    }

    private fun show(items: List<ChatItem>) = show(messages(*items.toTypedArray()))

    private fun update(items: List<ChatItem>) {
        chat.state = (chat.state as ChatContentState.Messages).copy(chat = messages(*items.toTypedArray()).chat)
        compose.waitForIdle()
    }

    private val list: SemanticsNodeInteraction get() = compose.onNode(hasScrollToIndexAction())

    private fun text(part: String) = compose.onNodeWithText(part, substring = true)

    private fun top(part: String) = text(part).getUnclippedBoundsInRoot().top.value

    /** The upper edge of the field. */
    private val areaEnd get() = (compose.onRoot().getUnclippedBoundsInRoot().height - 78.dp).value

    /** Where the last line of the chat ends, above the field. */
    private fun assertAtEnd(last: String) {
        text(last).assertIsDisplayed()
        val distance = areaEnd - text(last).getUnclippedBoundsInRoot().bottom.value
        assertEquals("$last ends $distance above the edge", 12f, distance, 1f)
    }

    private fun assertStill(
        before: Float,
        after: Float,
    ) = assertEquals(before, after, 1f)

    /** The finger moves this many pixels of the design down, so the person reads further up. */
    private fun scrollUp(distance: Int) {
        list.performSemanticsAction(SemanticsActions.ScrollBy) { scroll ->
            assertTrue(scroll(0f, -distance * compose.density.density))
        }
        compose.waitForIdle()
    }

    private fun hold(part: String) {
        text(part).performTouchInput { longClick(Offset(20.dp.toPx(), 10.dp.toPx())) }
        compose.waitForIdle()
    }

    private fun tap(label: String) {
        compose.onNodeWithText(label).performClick()
        compose.waitForIdle()
    }

    private fun isShown(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()

    // What is read

    @Test
    fun aLongChatOpensAtItsEnd() {
        show(turns(500))
        assertAtEnd("answer 499")
        compose.onNodeWithContentDescription(TO_END).assertDoesNotExist()
    }

    @Test
    fun theEndIsFollowedWhileAnAnswerGrows() {
        val before = turns(500)
        show(before)
        var words = "One more line."
        for (index in 1..12) {
            words += " It grows by a line with every step, as an answer does while it is being written."
            update(before + said(words, id = "growing"))
            assertAtEnd("One more line.")
        }
        update(before + said(words, id = "growing") + asked("and the next one"))
        text("and the next one").assertIsDisplayed()
    }

    @Test
    fun aGrowingAnswerBehindTheSameWorkLineMarksNewActivity() {
        val before = turns(60)
        val thinking = working(Now.Thinking, 3)
        show(before + said("One line", id = "growing") + thinking)
        scrollUp(3000)
        compose.onNodeWithContentDescription(TO_END).assertIsDisplayed()
        update(before + said("One line and another", id = "growing") + thinking)
        compose.onNodeWithContentDescription("New activity").assertIsDisplayed().performClick()
        text("One line and another").assertIsDisplayed()
        compose.onNodeWithContentDescription("New activity").assertDoesNotExist()
    }

    @Test
    fun nothingMovesWhileThePersonReadsFurtherUp() {
        val before = turns(500)
        show(before)
        scrollUp(600)
        val visible = visibleAnswer(490..499)
        val place = top(visible)
        update(before + working(Now.Thinking, 3))
        assertStill(place, top(visible))
        update(before + said("Something new. ".repeat(80), id = "new"))
        assertStill(place, top(visible))
        compose.onNodeWithContentDescription("New activity").performClick()
        assertAtEnd("Something new.")
        compose.onNodeWithContentDescription("New activity").assertDoesNotExist()
        compose.onNodeWithContentDescription(TO_END).assertDoesNotExist()
    }

    @Test
    fun aButtonLeadsBackToTheEnd() {
        show(turns(500))
        // So little is still the end.
        scrollUp(20)
        compose.onNodeWithContentDescription(TO_END).assertDoesNotExist()
        scrollUp(6_000)
        compose.onNodeWithContentDescription("New activity").assertDoesNotExist()
        compose.onNodeWithContentDescription(TO_END).performClick()
        assertAtEnd("answer 499")
        compose.onNodeWithContentDescription(TO_END).assertDoesNotExist()
        // From here on it follows again.
        update(turns(501))
        assertAtEnd("answer 500")
    }

    @Test
    fun aFingerLeavesTheEndAndComesBack() {
        val before = turns(40)
        show(before)
        list.performTouchInput { swipeDown() }
        compose.onNodeWithContentDescription(TO_END).assertIsDisplayed()
        repeat(6) { list.performTouchInput { swipeUp() } }
        compose.waitForIdle()
        compose.onNodeWithContentDescription(TO_END).assertDoesNotExist()
        update(turns(41))
        assertAtEnd("answer 40")
    }

    @Test
    fun theOwnMessageLeadsToTheEnd() {
        val before = turns(60)
        show(before)
        scrollUp(3_000)
        update(before + asked("just sent", isOnItsWay = true))
        text("just sent").assertIsDisplayed().assert(hasStateDescription("On its way"))
        compose.onNodeWithContentDescription("New activity").assertDoesNotExist()
        // Another person's message doesn't.
        scrollUp(3_000)
        update(before + asked("just sent") + asked("from the team", author = Author("Maya")))
        compose.onNodeWithContentDescription("New activity").assertIsDisplayed()
    }

    @Test
    fun olderMessagesComeBeforeTheTopIsReachedAndNothingMoves() {
        val newer = turns(40, from = 500)
        show(messages(*newer.toTypedArray()).copy(hasOlder = true))
        assertEquals(emptyList<String>(), chat.calls)
        list.performScrollToIndex(15)
        compose.waitForIdle()
        assertEquals(listOf(FakeChat.OLDER), chat.calls)
        val visible = "answer 505"
        val place = top(visible)
        update(turns(500) + newer)
        assertStill(place, top(visible))
        // The new ones are really there, up to the first.
        repeat(20) {
            list.performScrollToIndex(0)
            compose.waitForIdle()
        }
        text("question 0").assertIsDisplayed()
    }

    @Test
    fun aFastScrollGoesOnWhenOlderMessagesCome() {
        val newer = turns(60, from = 500)
        show(messages(*newer.toTypedArray()).copy(hasOlder = true))
        list.performScrollToIndex(120)
        compose.waitForIdle()
        compose.mainClock.autoAdvance = false
        list.performTouchInput { swipeDown(startY = 100f, endY = 1_100f, durationMillis = 60) }
        compose.mainClock.advanceTimeBy(100)
        compose.runOnIdle { chat.state = messages(*(turns(500) + newer).toTypedArray()) }
        compose.waitForIdle()
        compose.mainClock.advanceTimeBy(50)
        val visible = visibleAnswer(500..559)
        val place = top(visible)
        compose.mainClock.advanceTimeBy(32)
        assertTrue("$visible stopped at $place", text(visible).getUnclippedBoundsInRoot().top.value > place + 40)
    }

    @Test
    fun aPageThatDidntComeIsAskedForAgain() {
        show(messages(*turns(8).toTypedArray()).copy(hasOlder = true))
        list.performScrollToIndex(0)
        compose.waitForIdle()
        val times = chat.calls.size
        chat.state = (chat.state as ChatContentState.Messages).copy(isLoadingOlder = true)
        compose.onNodeWithContentDescription("Loading earlier messages").assertIsDisplayed()
        scrollUp(-100)
        scrollUp(100)
        assertEquals("not while one is on its way", times, chat.calls.size)
        chat.state = (chat.state as ChatContentState.Messages).copy(isLoadingOlder = false)
        compose.waitForIdle()
        assertEquals("not by itself", times, chat.calls.size)
        scrollUp(-100)
        scrollUp(100)
        assertTrue(chat.calls.size > times)
    }

    @Test
    fun aSavedCopyGetsTheNewsWithoutAJump() {
        val saved = turns(50)
        show(messages(*saved.toTypedArray()).copy(isGettingNews = true))
        compose.onNodeWithContentDescription("Loading").assertIsDisplayed()
        assertAtEnd("answer 49")
        scrollUp(700)
        val visible = visibleAnswer(40..49)
        val place = top(visible)
        chat.state = messages(*turns(70).toTypedArray())
        compose.waitForIdle()
        assertStill(place, top(visible))
        compose.onNodeWithContentDescription("Loading").assertDoesNotExist()
        assertStill(place, top(visible))
    }

    @Test
    fun thePlaceIsKeptWhenThePersonComesBack() {
        show(turns(300))
        list.performScrollToIndex(200)
        scrollUp(30)
        val visible = "answer 66"
        val place = top(visible)
        screens.emulateSavedInstanceStateRestore()
        compose.waitForIdle()
        assertStill(place, top(visible))
    }

    @Test
    fun theEndIsKeptWhenThePersonComesBack() {
        show(turns(300))
        screens.emulateSavedInstanceStateRestore()
        compose.waitForIdle()
        assertAtEnd("answer 299")
    }

    @Test
    fun aNarrowerScreenKeepsWhatIsRead() {
        show(turns(300))
        list.performScrollToIndex(200)
        width = 300.dp
        compose.waitForIdle()
        text("answer 66").assertIsDisplayed()
    }

    @Test
    fun theKeyboardPushesTheEndUpAndLeavesOtherPlaces() {
        show(turns(300))
        bottom = 378.dp
        compose.waitForIdle()
        val distance = areaEnd - 300 - text("answer 299").getUnclippedBoundsInRoot().bottom.value
        assertEquals(12f, distance, 1f)
        bottom = 78.dp
        compose.waitForIdle()
        assertAtEnd("answer 299")
        scrollUp(3_000)
        val visible = visibleAnswer(270..299)
        val place = top(visible)
        bottom = 378.dp
        compose.waitForIdle()
        assertStill(place, top(visible))
    }

    /** One of these answers whose first line is on the upper half of the screen. */
    private fun visibleAnswer(numbers: IntRange): String =
        numbers.map { "answer $it." }.first { part ->
            val nodes = compose.onAllNodesWithText(part, substring = true).fetchSemanticsNodes()
            nodes.any { it.positionInRoot.y / compose.density.density in 110f..400f }
        }

    @Test
    fun whatIsNewFadesInWithoutMovingAnything() {
        val before = turns(1)
        show(before)
        val place = top("answer 0")
        compose.mainClock.autoAdvance = false
        compose.runOnIdle { chat.state = messages(*(before + said("brand new")).toTypedArray()) }
        repeat(4) {
            compose.waitForIdle()
            compose.mainClock.advanceTimeByFrame()
        }
        assertStill(place, top("answer 0"))
        val dim = brightest("brand new")
        compose.mainClock.advanceTimeBy(1_000)
        assertTrue(brightest("brand new") > dim + .2f)
        assertStill(place, top("answer 0"))
    }

    private fun brightest(part: String): Float {
        val pixels = text(part).captureToImage().toPixelMap()
        return (0 until pixels.width).maxOf { x -> (0 until pixels.height).maxOf { pixels[x, it].luminance() } }
    }

    // Lines between the messages

    @Test
    fun theLiveLineTicksAndBecomesTheGroupInItsPlace() {
        val asked = asked("run the tests")
        val before = said("I run them now.", isAnswer = false)
        show(
            listOf(asked, before, working(Now.Doing(step(Step.Kind.Tool, title = "Running the tests")), 59, "work")),
        )
        text("Running the tests").assert(hasClickAction())
        assertTrue(isShown("59s"))
        val place = top("I run them now.")
        val row = text("Running the tests").getUnclippedBoundsInRoot()
        chat.time += 1_000
        compose.mainClock.advanceTimeBy(1_000)
        compose.waitForIdle()
        text("1m 00s").assertIsDisplayed()
        update(listOf(asked, before, group(Activity.Ran to 2, id = "work"), said("They pass.")))
        assertStill(place, top("I run them now."))
        val group = text("Ran 2 commands").getUnclippedBoundsInRoot()
        assertStill(row.top.value, group.top.value)
        assertStill(row.height.value, group.height.value)
        text("Ran 2 commands").performClick()
        assertEquals(listOf("open work"), chat.calls)
    }

    @Test
    fun aLineWithNothingToOpenIsNoButton() {
        show(listOf(asked("go on"), working(Now.MakingRoom, 14)))
        text("Compacting").assert(!hasClickAction())
        compose.onNodeWithText("Writing").assertDoesNotExist()
        update(listOf(asked("go on"), said("The first wor"), working(Now.Writing)))
        compose.onNodeWithContentDescription("Writing").assertIsDisplayed()
    }

    @Test
    fun workOfAnotherChatThatIsOverIsAQuietLine() {
        show(listOf(asked("give it away"), turning(Turning.Change.ChatFinished), said("It is done")))
        val line = text("Chat finished").assertIsDisplayed().assert(!hasClickAction())
        assertFalse(line.fetchSemanticsNode().config.contains(SemanticsActions.OnLongClick))
        val place = line.getUnclippedBoundsInRoot()
        assertEquals(width.value / 2, (place.left + place.right).value / 2, 1f)
    }

    @Test
    fun anAnswerCanBeCopiedAndShared() {
        val answer = said("The answer")
        show(listOf(asked("question"), answer, end(answer)))
        compose.mainClock.autoAdvance = false
        compose.onNodeWithContentDescription("Copy").performClick()
        compose.mainClock.advanceTimeBy(300)
        compose.onNodeWithContentDescription("Copied").assertIsDisplayed()
        compose.mainClock.advanceTimeBy(1_500)
        compose.onNodeWithContentDescription("Copied").assertDoesNotExist()
        compose.onNodeWithContentDescription("Copy").assertIsDisplayed()
        compose.onNodeWithContentDescription("Share").performClick()
        assertEquals("The answer", clipboard.text)
        assertEquals(listOf("share The answer"), chat.calls)
        for (label in listOf("Copy", "Share")) {
            val size = compose.onNodeWithContentDescription(label).getUnclippedBoundsInRoot()
            assertTrue("$label is $size", size.width >= 44.dp && size.height >= 48.dp)
        }
    }

    @Test
    fun onlyTheLatestFinishedAnswerHasButtonsEvenAfterAnUnansweredRequest() {
        val first = said("First reply")
        val latest = said("Latest reply")
        val unanswered = asked("Try once more")
        val finished = listOf(asked("Start"), first, end(first), asked("Go on"), latest, end(latest))
        val changed = end(said("", id = "changes")).copy(hasChanges = true)
        show(finished + unanswered + changed)
        for (label in listOf("Copy", "Share")) {
            val button = compose.onNodeWithContentDescription(label).assertIsDisplayed()
            val bounds = button.getUnclippedBoundsInRoot()
            assertTrue(bounds.top.value > top(latest.text) && bounds.bottom.value <= top(unanswered.text))
            button.performClick()
        }
        compose.waitForIdle()
        assertEquals(latest.text, clipboard.text)
        assertEquals(listOf("share ${latest.text}"), chat.calls)
    }

    @Test
    fun somethingUnknownLeadsToThePlayStore() {
        show(listOf(asked("question"), Unreadable("new"), said("The rest reads as always")))
        tap("Update Zeros to see this message")
        text("The rest reads as always").assertIsDisplayed()
        assertEquals(listOf("update"), chat.calls)
    }

    @Test
    fun theFirstMessageStandsBelowTheDayTheChatBegan() {
        show(messages(asked("question"), startedAt = ChatSamples.STARTED))
        val started = compose.onNode(hasTextThat { it.startsWith("Started ") && "December" in it && "12" in it })
        assertTrue(started.getUnclippedBoundsInRoot().bottom < text("question").getUnclippedBoundsInRoot().top)
        // Nothing is known about the beginning while there may be more.
        chat.state = messages(asked("question")).copy(hasOlder = true)
        compose.onNodeWithText("Started", substring = true).assertDoesNotExist()
    }

    private fun hasTextThat(isRight: (String) -> Boolean) =
        SemanticsMatcher("has the right text") { node ->
            node.config.getOrNull(SemanticsProperties.Text)?.any { isRight(it.text) } == true
        }

    // A message of a person

    @Test
    fun aLongMessageUnfoldsAndFoldsInItsPlace() {
        show(turns(20) + ChatSamples.LONG_MESSAGE + said("A short answer"))
        val folded = text("The list on Home").getUnclippedBoundsInRoot()
        // The words fade out, so nothing else has to say that they go on.
        val drawn = mutableListOf<TextLayoutResult>()
        text("The list on Home").performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(drawn)) }
        assertFalse(drawn.single().isLineEllipsized(drawn.single().lineCount - 1))
        tap("Show more")
        val open = text("The list on Home").getUnclippedBoundsInRoot()
        assertTrue(open.height > folded.height + 20.dp)
        assertStill(folded.top.value, open.top.value)
        scrollUp(-200)
        tap("Show less")
        assertStill(folded.height.value, text("The list on Home").getUnclippedBoundsInRoot().height.value)
        text("The list on Home").assertIsDisplayed()
        tap("Show more")
        screens.emulateSavedInstanceStateRestore()
        compose.waitForIdle()
        assertStill(open.height.value, text("The list on Home").getUnclippedBoundsInRoot().height.value)
        foldExpandedMessage()
        compose.onNodeWithText("Show more").assertIsDisplayed()
    }

    private fun foldExpandedMessage() {
        // Expanding keeps the reading place, so the last line can be below the screen.
        list.performScrollToNode(hasText("Show less"))
        val fold = compose.onNodeWithText("Show less").assertIsDisplayed()
        fold
            .assertTextEquals("Show less")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
            .assert(hasClickAction())
            .performSemanticsAction(SemanticsActions.OnClick)
    }

    @Test
    fun aMessageOfSevenLinesDoesntFold() {
        show(listOf(asked((1..7).joinToString("\n") { "line $it" })))
        compose.onNodeWithText("Show more").assertDoesNotExist()
        update(listOf(asked((1..8).joinToString("\n") { "line $it" })))
        compose.onNodeWithText("Show more").assertExists()
    }

    @Test
    fun aMessageShowsWhoSentItAndWhat() {
        val photo = Attachment("sketch.png", "image/png", Attachment.Kind.Image, thumbnail = "data:image/png;base64,!!")
        val file = Attachment("rules.md", "text/markdown", Attachment.Kind.Text, size = 4_096, path = "docs/rules.md")
        val gone = Attachment("gone.md", "text/markdown", Attachment.Kind.Text)
        show(listOf(asked("look at these", attachments = listOf(photo, file, gone), author = Author("Maya"))))
        text("Maya").assertIsDisplayed()
        text("4 KB").assertIsDisplayed()
        compose.onNodeWithContentDescription("sketch.png").performClick()
        text("rules.md").performClick()
        assertEquals(listOf("open sketch.png of look at these", "open rules.md of look at these"), chat.calls)
        // Nobody knows where it is.
        text("gone.md").assert(!hasClickAction())
        text("look at these").assert(isHeading())
    }

    @Test
    fun messagesThatChangeArePale() {
        val question = asked("the changed one")
        val items = listOf(asked("first"), said("first answer"), question, said("second answer"))
        show(items)
        val bright = brightest("second answer")
        chat.state = messages(*items.toTypedArray()).copy(changing = question.id)
        compose.waitForIdle()
        assertTrue(brightest("second answer") < bright / 2)
        assertTrue(brightest("the changed one") < bright / 2)
        assertEquals(bright, brightest("first answer"), .05f)
    }

    // The menus

    @Test
    fun theMenuOfAnAnswerDoesWhatItSays() {
        chat.canBranch = true
        val answer = said("The answer")
        show(listOf(asked("question"), answer, end(answer)))
        for (row in listOf("Copy", "Share", "Side chat from here", "Details")) {
            hold("The answer")
            tap(row)
            assertFalse("$row closes the menu", isShown("Select text"))
        }
        assertEquals(List(4) { HapticFeedbackType.LongPress }, vibrations)
        assertEquals(
            listOf("copy The answer", "share The answer", "branch The answer", "details of end of The answer"),
            chat.calls,
        )
    }

    @Test
    fun theMenuOfAMessageDoesWhatItSays() {
        chat.canChange = true
        show(listOf(asked("question"), said("The answer")))
        for (row in listOf("Copy", "Share", "Edit and send again")) {
            hold("question")
            tap(row)
        }
        assertEquals(listOf("copy question", "share question", "change question"), chat.calls)
    }

    @Test
    fun aMenuOffersOnlyWhatIsPossible() {
        chat.canBranch = false
        chat.canChange = true
        val between = said("In between", isAnswer = false)
        val answer = said("The answer")
        show(
            listOf(
                asked("from the team", author = Author("Maya")),
                between,
                group(Activity.Ran to 1),
                answer,
                end(answer, details = null),
                asked("still on its way", isOnItsWay = true),
            ),
        )
        for (message in listOf("from the team", "In between", "The answer", "still on its way")) {
            chat.canBranch = message == "In between"
            hold(message)
            assertTrue(isShown("Select text"))
            for (row in listOf("Side chat from here", "Details", "Edit and send again")) {
                assertFalse("$message offers $row", isShown(row))
            }
            compose.pressBack()
            assertFalse("Back closes the menu of $message", isShown("Select text"))
        }
        assertEquals(emptyList<String>(), chat.calls)
    }

    @Test
    fun onlyTheOwnWordsOfAPersonCanBeSentAgain() {
        chat.canChange = true
        show(listOf(asked("ordinary"), asked("sent by Zeros").copy(canChange = false)))
        for ((message, canChange) in listOf("ordinary" to true, "sent by Zeros" to false)) {
            hold(message)
            assertTrue(isShown("Select text"))
            assertEquals(message, canChange, isShown("Edit and send again"))
            compose.pressBack()
        }
    }

    @Test
    fun aPictureWithoutWordsCanOnlyBeSentAgain() {
        val picture = Attachment("shot.png", "image/png", Attachment.Kind.Image, path = "shot.png")
        val sent = compose.onNodeWithContentDescription("shot.png")
        chat.canChange = true
        show(messages(asked("", "one", listOf(picture))).copy(canChange = true))
        sent.performTouchInput { longClick() }
        compose.waitForIdle()
        for (row in listOf("Copy", "Select text", "Share")) assertFalse(row, isShown(row))
        assertEquals("the picture stays closed", emptyList<String>(), chat.calls)
        tap("Edit and send again")
        assertEquals(1, chat.calls.size)
        sent.assert(!hasStateDescription("On its way"))

        update(listOf(asked("", "one", listOf(picture), isOnItsWay = true)))
        sent.assert(hasStateDescription("On its way"))
        sent.performTouchInput { longClick() }
        compose.waitForIdle()
        assertFalse(isShown("Edit and send again"))
    }

    @Test
    fun aMenuFitsOnTheScreenAndClosesWithATapBesideIt() {
        chat.canBranch = true
        val answers = turns(20).map { if (it is Said) it.copy(text = "answer") else it }
        show(answers)
        for (y in listOf(140, 400, 780)) {
            for (x in listOf(4, 200, 408)) {
                compose.onRoot().performTouchInput { longClick(Offset(x.dp.toPx(), y.dp.toPx())) }
                compose.waitForIdle()
                if (!isShown("Select text")) continue
                val screen = compose.onRoot().getUnclippedBoundsInRoot()
                for (row in listOf("Copy", "Share")) {
                    val place = compose.onNodeWithText(row).getUnclippedBoundsInRoot()
                    assertTrue(
                        "$row at $place",
                        place.left >= 8.dp && place.right <= screen.right - 8.dp &&
                            place.top >= 8.dp && place.bottom <= screen.bottom - 8.dp,
                    )
                }
                compose.onRoot().performTouchInput { click(Offset(2.dp.toPx(), 2.dp.toPx())) }
                compose.waitForIdle()
                assertFalse(isShown("Select text"))
            }
        }
    }

    @Test
    fun aScreenReaderOpensTheMenuAndThenOnlyReadsIt() {
        chat.state = messages(asked("question"), said("The answer"))
        compose.useAppWindow()
        // The whole chat takes what lies behind a menu out of reach.
        compose.setContent { chat.Screens() }
        compose
            .onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick))
            .assertCountEquals(2)
        text("question").performSemanticsAction(SemanticsActions.OnLongClick)
        compose.waitForIdle()
        compose.onNodeWithText("The answer").assertDoesNotExist()
        compose.onNodeWithText("Select text").assertIsDisplayed()
        compose.pressBack()
        text("The answer").assertIsDisplayed()
    }

    @Test
    fun aLinkDoesntOpenWhenAFingerWasHeldOnIt() {
        val file = Target.File("docs/rules.md")
        val link = Span("rules.md", target = file)
        show(listOf(asked("question"), said("rules.md", ChatSamples.paragraph(link))))
        hold("rules.md")
        assertTrue(isShown("Select text"))
        assertEquals(emptyList<String>(), chat.calls)
        compose.pressBack()
        text("rules.md").performTouchInput { click(Offset(20.dp.toPx(), 10.dp.toPx())) }
        assertEquals(listOf("follow $file"), chat.calls)
    }

    @Test
    fun wordsCanBeSelectedUntilBackOrATapElsewhere() {
        show(listOf(asked("question"), group(Activity.Ran to 1), said("The answer")))
        assertFalse(isSelected("The answer"))
        hold("The answer")
        tap("Select text")
        assertTrue(isSelected("The answer"))
        compose.pressBack()
        assertFalse(isSelected("The answer"))
        hold("The answer")
        tap("Select text")
        assertTrue(isSelected("The answer"))
        // The tap ends the selection and does nothing else.
        text("Ran 1 command").performClick()
        compose.waitForIdle()
        assertFalse(isSelected("The answer"))
        assertEquals(emptyList<String>(), chat.calls)
        text("Ran 1 command").performClick()
        assertEquals(1, chat.calls.size)
    }

    /** Selected words have another ground than the page. */
    private fun isSelected(
        part: String,
        ground: Color = ZerosColors.bg1,
    ): Boolean {
        val pixels = text(part).captureToImage().toPixelMap()
        val same = (0 until pixels.width).sumOf { x -> (0 until pixels.height).count { pixels[x, it] == ground } }
        return same < pixels.width * pixels.height / 2
    }

    @Test
    fun selectingAFoldedMessageShowsAllOfIt() {
        show(listOf(ChatSamples.LONG_MESSAGE, said("The answer")))
        val folded = text("The list on Home").getUnclippedBoundsInRoot().height
        hold("The list on Home")
        tap("Select text")
        assertTrue(text("The list on Home").getUnclippedBoundsInRoot().height > folded + 20.dp)
        assertTrue(isSelected("The list on Home", ZerosColors.bg2))
    }

    @Test
    fun aMessageOfOneVeryLongWordIsBrokenAndCopiedAsItIs() {
        val word = HUGE_WORD.take(40_000)
        show(listOf(asked(word), said("The answer")))
        tap("Show more")
        list.performScrollToIndex(0)
        val shown = compose.textsWith("a,b;").single()
        assertTrue("${shown.length}", shown.length > word.length && shown.split('\u200A').all { it.length <= 1000 })
        hold("a,b;")
        tap("Select text")
        text("a,b;").performKeyInput { withKeyDown(Key.CtrlLeft) { pressKey(Key.C) } }
        compose.waitForIdle()
        assertEquals(word, clipboard.text)
    }

    // Without messages

    @Test
    fun theShapesComeOnlyIfLoadingTakesAMoment() {
        compose.mainClock.autoAdvance = false
        chat.state = ChatContentState.Loading
        compose.setContent { chat.Content() }
        compose.mainClock.advanceTimeBy(200)
        compose.onNodeWithContentDescription("Loading the chat").assertDoesNotExist()
        compose.mainClock.advanceTimeBy(300)
        compose.onNodeWithContentDescription("Loading the chat").assertIsDisplayed()
    }

    @Test
    fun aChatThatCantBeShownSaysWhy() {
        show(ChatContentState.Nothing(Why.NotLoaded))
        text("Couldn’t load this chat").assertIsDisplayed()
        tap("Try again")
        chat.state = ChatContentState.Nothing(Why.Offline)
        text("You’re offline").assertIsDisplayed()
        tap("Try again")
        chat.state = ChatContentState.Nothing(Why.Gone)
        text("This chat is no longer available").assertIsDisplayed()
        tap("Back to Home")
        chat.state = ChatContentState.Empty
        text("No messages yet").assertIsDisplayed()
        assertEquals(listOf("try again", "try again", "home"), chat.calls)
    }

    // What may come from the server, and how the phone is set

    @Test
    fun wrongDataDoesntBreakAnything() {
        val same = asked("the same id", id = "same")
        show(
            listOf(
                same,
                same.copy(text = "once more"),
                said("and an answer", id = "same"),
                asked("", id = "empty"),
                said("", id = "blank"),
                end(said("", id = "blank")),
                asked("\n".repeat(20_000) + "word ".repeat(200_000), id = "huge"),
            ),
        )
        list.performScrollToIndex(0)
        for (text in listOf("the same id", "once more", "and an answer")) text(text).assertExists()
        compose.onNodeWithContentDescription("Copy").assertDoesNotExist()
        update(emptyList())
    }

    @Test
    fun everythingCanBeReadWithTheLargestLetters() {
        fontScale = 2f
        val words = "Explored 12 files, edited 3 files, ran 4 commands, searched the web 2 times"
        val counts =
            group(Activity.Explored to 12, Activity.Edited to 3, Activity.Ran to 4, Activity.Searched to 2)
        show(listOf(asked("question"), counts, ChatSamples.LONG_MESSAGE, working(Now.Thinking, 8)))
        val line = compose.onNode(hasTextThat { it.startsWith(words.substringBefore(",")) })
        // All words are there, on more than one line.
        assertTrue(line.getUnclippedBoundsInRoot().height > 60.dp)
        tap("Show more")
        foldExpandedMessage()
        compose.onNodeWithText("Show more").assertIsDisplayed()
        hold("question")
        for (row in listOf("Copy", "Select text", "Share")) compose.onNodeWithText(row).assertIsDisplayed()
    }

    private companion object {
        const val TO_END = "Go to the newest message"
    }
}
