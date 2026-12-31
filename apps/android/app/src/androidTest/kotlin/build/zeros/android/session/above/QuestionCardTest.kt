package build.zeros.android.session.above

import android.os.Build
import android.view.WindowManager.LayoutParams.FLAG_SECURE
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.SessionSamples
import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Ask
import build.zeros.core.asks.Delivery
import build.zeros.core.asks.OnlyOnMac
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Question
import build.zeros.core.asks.Unknown
import build.zeros.core.asks.WaitingAsk
import build.zeros.core.turns.Working
import build.zeros.session.above.AboveMenu
import build.zeros.session.above.AskDrafts
import build.zeros.session.above.AskedQuestion
import build.zeros.session.above.OnlyOnMacCard
import build.zeros.session.above.QuestionDraft
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/** Every question as its drawing shows it, under the number it has there, and what the person can do with it. */
@RunWith(AndroidJUnit4::class)
class QuestionCardTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { AboveStage(compose, SessionSamples.asking) }
    private val answers = mutableListOf<Answer>()
    private var retries = 0
    private var delivery by mutableStateOf<Delivery>(Delivery.Waiting)
    private var now = NOW

    @Before
    fun open() = stage.open()

    /** The card as a screen has it: it opens the message field for the person, and an answer is on its way at once. */
    private fun show(
        ask: Question,
        draft: QuestionDraft = QuestionDraft(ask),
        count: Int = 1,
        isNew: Boolean = false,
        delivery: Delivery = Delivery.Waiting,
        typed: String? = null,
    ): QuestionDraft {
        answers.clear()
        retries = 0
        this.delivery = delivery
        stage.show(
            isNew = isNew,
            words = typed,
        ) {
            AskedQuestion(
                waiting = WaitingAsk(ask, this@QuestionCardTest.delivery, NOW),
                count = count,
                draft = draft,
                onAnswer = {
                    answers += it
                    this@QuestionCardTest.delivery = Delivery.Answering(it)
                },
                onRetry = { retries++ },
                onWrite = { draft.isWriting = true },
                onOpen = { draft.isWriting = false },
                clock = { now },
            )
        }
        return draft
    }

    private fun row(text: String): SemanticsNodeInteraction =
        compose.onNode(hasText(text, substring = true) and hasClickAction() and stage.isInCards)

    private fun close() = stage.icon("Skip the question").performClick()

    @Test
    fun oneAnswer() {
        show(LOADER)
        for (word in listOf("Which loader should a working row show?", "Run stream Recommended", "As it is today")) {
            compose.onNodeWithText(word, substring = true).assertIsDisplayed()
        }
        stage.screenshot("session-045")
        stage.buttons().assertCountEquals(5)
        row("Run stream Recommended").assertIsSelected()

        row("Agent puzzle").performClick().assertIsSelected()
        row("Run stream Recommended").assertIsNotSelected()
        assertEquals("a tap on an option sends nothing", emptyList<Answer>(), answers)
        stage.press("Send answer")
        assertEquals(listOf(Answer.Picks(mapOf("loader" to Pick(setOf("puzzle"))))), answers)
    }

    @Test
    fun severalAnswers() {
        show(PLACES)
        stage.screenshot("session-046")
        row("Pull to refresh").assertIsOn()
        row("The list of chats").assertIsOff().performClick().assertIsOn()
        stage.press("Send 3 answers")
        assertEquals(listOf(Answer.Picks(mapOf("places" to Pick(setOf("home", "pull", "chats"))))), answers)

        val other = show(PLACES)
        row("Pull to refresh").performClick()
        compose.onNodeWithText("Send 1 answer").assertIsEnabled()
        row("Working rows on Home").performClick()
        compose.onNodeWithText("Send answer").assertIsNotEnabled()
        other.write("In the title")
        compose.waitForIdle()
        compose.onNodeWithText("Send 1 answer").assertIsEnabled()
        row("The start of the app").performClick()
        stage.screenshot("session-046-own-words")
        stage.icon("Remove your words").performClick()
        compose.onNodeWithText("Type something…").assertDoesNotExist()
        stage.press("Send 1 answer")
        assertEquals(listOf(Answer.Picks(mapOf("places" to Pick(setOf("start"))))), answers)
        assertNull(other.words)
    }

    @Test
    fun yourOwnWords() {
        val draft = show(LOADER, typed = OWN)
        compose.onNodeWithText("Type something…").assertDoesNotExist()
        draft.isWriting = true
        compose.waitForIdle()
        assertTrue(draft.isFolded && draft.takesFieldWords)
        stage.letStand()
        compose.onNodeWithText("Send answer").assertDoesNotExist()
        compose.onNodeWithText("Run stream · Agent puzzle · The logo, then the run stream").assertIsDisplayed()
        stage.buttons().assertCountEquals(1)
        stage.screenshot("session-047")
        stage.screenshot("composer-083")
        row("Which loader").performClick()
        compose.onNodeWithText("Send answer").assertIsDisplayed()

        assertNull("no words are no answer", draft.write("  "))
        val answer = Answer.Picks(mapOf("loader" to Pick(words = OWN)))
        assertEquals(answer, draft.write(OWN))
        stage.letStand()
        stage.screenshot("session-045-own-words")
        assertEquals("they are there to go on with", OWN, draft.words)
        row(OWN).assertIsSelected()
        row("Run stream Recommended").assertIsNotSelected()
        stage.press("Send answer")
        assertEquals(listOf(answer), answers)

        show(LOADER, draft)
        row("Agent puzzle").performClick()
        assertNull("an option takes their place", draft.words)
    }

    /** Only words go with an answer, so a picture is a message of its own. The card is the same. */
    @Test
    fun foldedWhileTheAnswerIsOnItsWay() {
        val draft = QuestionDraft(LOADER).apply { isWriting = true }
        val answer = checkNotNull(draft.write(OWN))
        assertTrue("the card doesn't open once more for it", draft.isFolded)
        show(LOADER, draft, typed = "", delivery = Delivery.Answering(answer))
        row("Which loader").performClick()
        assertTrue(draft.isFolded)
        delivery = Delivery.NotDelivered(answer)
        compose.waitForIdle()
        compose.onNodeWithText("Your answer didn’t arrive.").assertIsDisplayed()
        stage.screenshot("session-064-folded")
        row("Which loader").performClick()
        stage.letStand()
        stage.press("Try again")
        assertEquals(1, retries)
    }

    @Test
    fun severalQuestions() {
        val draft = show(THREE)
        compose.onNodeWithText("Back").assertDoesNotExist()
        compose.onNodeWithContentDescription("1 of 3").assertIsDisplayed()
        stage.screenshot("session-048-first")
        stage.press("Next")
        stage.press("Next")
        compose.onNodeWithText("What about people who turned off motion?").assertIsDisplayed()
        stage.letStand()
        stage.screenshot("session-048")
        row("A word instead").performClick()
        stage.press("Next")
        stage.letStand()
        compose.onNodeWithText("Send answers").assertIsNotEnabled()
        row("Yes").performClick()
        stage.screenshot("session-048-last")
        stage.press("Back")
        stage.letStand()
        row("A word instead").assertIsSelected()
        stage.press("Next")
        stage.letStand()
        stage.press("Send answers")
        val picks = mapOf("loader" to Pick(setOf("run")), "motion" to Pick(setOf("word")), "push" to Pick(setOf("yes")))
        assertEquals(listOf(Answer.Picks(picks)), answers)
        assertTrue(draft.takesFieldWords)
    }

    @Test
    fun ownWordsAmongSeveralQuestions() {
        val draft = show(THREE, typed = OWN)
        draft.isWriting = true
        assertNull("two are still open", draft.write(OWN))
        assertFalse("the next question shows its options", draft.isWriting)
        compose.waitForIdle()
        compose.onNodeWithText("What about people who turned off motion?").assertIsDisplayed()
        draft.isWriting = true
        compose.waitForIdle()
        compose.onNodeWithText("2 of 3").assertIsDisplayed()
        stage.screenshot("session-047-several")
        assertNull(draft.write("Slower"))
        val picks = mapOf("loader" to Pick(words = OWN), "motion" to Pick(words = "Slower"))
        assertEquals(Answer.Picks(picks + ("push" to Pick(words = "Later"))), draft.write("Later"))
    }

    @Test
    fun aHugeWordIsBroken() {
        val option = Question.Option("a", HUGE_WORD, HUGE_WORD, null, false, false, false, null)
        show(question(item("a", HUGE_WORD, option)))
        compose.assertHugeWordIsBroken()
        compose.onAllNodesWithText("a,b;a,b;", substring = true).assertCountEquals(2)
    }

    @Test
    fun aSecret() {
        val draft = QuestionDraft(KEY)
        val card: @Composable ColumnScope.() -> Unit = {
            AskedQuestion(WaitingAsk(KEY, delivery, NOW), 1, draft, { answers += it }, {}, {}, {})
        }
        stage.show(false, AboveMenu(), AboveStage.KEYBOARD, cards = card) {
            if (draft.isTypingSecret) null else ({ SessionSamples.Field(SessionSamples.asking.stop) })
        }
        compose.onNodeWithText("Send").assertIsNotEnabled()
        compose.onNodeWithText("Enter a value…").assertIsDisplayed()
        val field = stage.input()
        field.performTextInput(SECRET)
        compose.waitForIdle()
        assertTrue(draft.isTypingSecret)
        stage.screenshot("session-049")
        val told = compose.onAllNodes(isRoot()).fetchSemanticsNodes().flatMap { it.everything() }
        assertEquals("nothing on the screen says it", emptyList<String>(), told.filter { SECRET in it })
        assertFalse(SECRET in draft.toString())
        assertFalse(SECRET in Delivery.Answering(Answer.Picks(mapOf("key" to Pick(words = SECRET)))).toString())

        stage.icon("Show the value").performClick()
        compose.onNodeWithText(SECRET).assertIsDisplayed()
        // Before Android 13 a phone takes no picture at all then, so this test gets none either.
        val isOld = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
        assertEquals(isOld, takesNoPicture())
        if (!isOld) stage.screenshot("session-049-shown")
        stage.icon("Hide the value").performClick()
        compose.onNodeWithText(SECRET).assertDoesNotExist()
        assertFalse(takesNoPicture())

        draft.isWriting = true
        assertFalse("its field stays in the card", draft.isFolded || draft.takesFieldWords)
        assertNull("the message field never answers it", draft.write("hello"))
        assertNull(draft.words)
        compose.waitForIdle()
        stage.press("Send")
        assertEquals(listOf(Answer.Picks(mapOf("key" to Pick(words = SECRET)))), answers)
    }

    private fun takesNoPicture(): Boolean = compose.activity.window.attributes.flags and FLAG_SECURE != 0

    @Test
    fun aSecretWithOptions() {
        val keep = option("keep", "The key from last time")
        val ask = LOADER.copy(items = listOf(LOADER.items[0], KEY.items[0].copy(options = listOf(keep))))
        val draft = show(ask)
        stage.press("Next")
        stage.letStand()
        val field = stage.input()
        field.performTextInput(SECRET)
        row("The key").assertIsNotSelected().performClick().assertIsSelected()
        compose.onNodeWithText("Enter a value…").assertIsDisplayed()
        field.performTextInput(SECRET)
        row("The key").assertIsNotSelected()
        stage.press("Back")
        assertFalse(draft.isTypingSecret)
        stage.letStand()
        stage.press("Next")
        stage.letStand()
        stage.press("Send answers")
        val picks = mapOf("loader" to Pick(setOf("run")), "key" to Pick(words = SECRET))
        assertEquals(listOf(Answer.Picks(picks)), answers)
    }

    @Test
    fun itSkipsByItself() {
        show(IDLE)
        compose.onNodeWithText("Skips in 0:42").assertIsDisplayed()
        stage.screenshot("session-051")
        now = NOW.plusSeconds(1)
        compose.mainClock.advanceTimeBy(1000)
        compose.onNodeWithText("Skips in 0:41").assertIsDisplayed()
        now = NOW.plusSeconds(60)
        compose.mainClock.advanceTimeBy(1000)
        compose.onNodeWithText("Skips in 0:00").assertIsDisplayed()
        stage.press("Send answer")
        assertEquals(listOf(Answer.Picks(mapOf("idle" to Pick(setOf("yes"))))), answers)

        now = NOW
        show(THREE.copy(skipsAt = NOW.plusSeconds(75)))
        compose.onNodeWithText("Skips in 1:15").assertIsDisplayed()
        stage.screenshot("session-051-several")
        show(LOADER.copy(stopsAt = NOW.plusSeconds(42)))
        compose.onNodeWithText("Skips in", substring = true).assertDoesNotExist()
    }

    @Test
    fun twoWait() {
        show(LOADER, count = 2)
        compose.onNodeWithText("1 of 2").assertIsDisplayed()
        stage.screenshot("session-062-question")
        close()
        assertEquals(listOf(Answer.Dismiss), answers)
    }

    @Test
    fun onItsWayAndNotArrived() {
        val answer = Answer.Picks(mapOf("loader" to Pick(setOf("run"))))
        show(LOADER, delivery = Delivery.Answering(answer))
        stage.screenshot("session-063-question")
        row("Agent puzzle").performClick().assertIsNotSelected()
        stage.press("Send answer")
        close()
        assertEquals(emptyList<Answer>(), answers)

        delivery = Delivery.NotDelivered(answer)
        compose.waitForIdle()
        compose.onNodeWithText("Your answer didn’t arrive.").assertIsDisplayed()
        stage.screenshot("session-064-question")
        stage.press("Try again")
        assertEquals(1, retries)
        assertEquals(emptyList<Answer>(), answers)
        row("Agent puzzle").performClick()
        compose.onNodeWithText("Try again").assertDoesNotExist()
        stage.press("Send answer")
        assertEquals(listOf(Answer.Picks(mapOf("loader" to Pick(setOf("puzzle"))))), answers)
        assertEquals(1, retries)
    }

    /** What didn't arrive was the cross, so nothing is chosen that could be tried again. */
    @Test
    fun aSkipThatDidNotArrive() {
        show(LOADER, delivery = Delivery.NotDelivered(Answer.Dismiss))
        compose.onNodeWithText("Try again").assertDoesNotExist()
        close()
        assertEquals(listOf(Answer.Dismiss), answers)
    }

    @Test
    fun aQuestionThatTakesANo() {
        val go = item("go", "Linear wants to go on", option("accept", "Continue"), takesWords = false)
        val ask = LOADER.copy(items = listOf(go), canDecline = true)
        show(ask)
        compose.onNodeWithText("Send answer").assertIsNotEnabled()
        compose.onNodeWithText("Type something…").assertDoesNotExist()
        stage.screenshot("session-045-decline")
        stage.press("Decline")
        assertEquals(listOf(Answer.Decline), answers)
        val draft = QuestionDraft(ask)
        draft.isWriting = true
        assertTrue("it makes room, but what is written is a message", draft.isFolded && !draft.takesFieldWords)

        show(THREE.copy(canDecline = true))
        stage.press("Decline")
        assertEquals(listOf(Answer.Decline), answers)
    }

    @Test
    fun aQuestionWithoutOptions() {
        val draft = show(LOADER.copy(items = listOf(LOADER.items[0].copy(options = emptyList()))))
        compose.onNodeWithText("Send answer").assertIsNotEnabled()
        stage.screenshot("session-045-no-options")
        compose.onNodeWithText("Type something…").assertDoesNotExist()
        draft.isWriting = true
        compose.waitForIdle()
        assertTrue(draft.isFolded)
        stage.buttons().assertCountEquals(1)
    }

    @Test
    fun theDraftStaysAsLongAsTheQuestion() {
        val drafts = AskDrafts()
        val draft = drafts.of(LOADER)
        draft.write(OWN)
        assertSame("it came again after a reconnect", draft, drafts.of(LOADER.copy(stopsAt = NOW)))
        val other = drafts.of(THREE)
        assertNotSame(draft, other)
        drafts.keep(listOf(WaitingAsk(THREE, Delivery.Waiting, NOW)))
        assertSame(other, drafts.of(THREE))
        assertNull("it was over", drafts.of(LOADER).words)
        val changed = LOADER.copy(items = LOADER.items.map { it.copy(prompt = "Another one?") })
        assertNotSame(drafts.of(LOADER), drafts.of(changed))
    }

    @Test
    fun aReplacementReturnsUnsentWordsOnceAndAReplayKeepsThem() {
        val returned = mutableListOf<String>()
        val drafts = AskDrafts(giveBack = { returned += it })
        val draft = drafts.of(LOADER)
        draft.write(OWN)
        assertSame(draft, drafts.of(LOADER.copy(stopsAt = NOW)))
        assertTrue(returned.isEmpty())
        val next = LOADER.copy(executionId = "another")
        assertNull(drafts.of(next).words)
        drafts.keep(emptyList())
        assertEquals(listOf(OWN), returned)
    }

    @Test
    fun aReplacementExecutionDoesNotInheritAnAnswer() {
        val drafts = AskDrafts()
        val first = drafts.of(KEY)
        show(KEY, first)
        stage.input().performTextInput(SECRET)
        val replacement = KEY.copy(executionId = "another")
        val fresh = drafts.of(replacement)
        assertNotSame(first, fresh)
        show(replacement, fresh)
        compose.onNodeWithText("Enter a value…").assertIsDisplayed()
        compose.onNodeWithText("Send").assertIsNotEnabled()
    }

    @Test
    fun aTapAtTheWrongMoment() {
        show(LOADER, isNew = true)
        stage.press("Send answer")
        assertEquals("the card just came", emptyList<Answer>(), answers)
        stage.letStand()
        compose.onNodeWithText("Send answer").performTouchInput { doubleClick() }
        compose.waitForIdle()
        assertEquals(1, answers.size)

        show(THREE)
        compose.onNodeWithText("Next").performTouchInput { doubleClick() }
        compose.waitForIdle()
        compose.onNodeWithContentDescription("2 of 3").assertIsDisplayed()
    }

    @Test
    fun longWordsAndLargeType() {
        val long =
            "Which of the loaders that exist on the phone should a row show while an agent works on it? ".repeat(
                4,
            )
        val options =
            List(12) { option("o$it", "The choice number $it, with a name that needs two lines on a phone", LONG) }
        val item = LOADER.items[0].copy(prompt = long, options = options)
        show(LOADER.copy(items = listOf(item)))
        stage.screenshot("session-045-long")
        compose.onNodeWithText("Send answer").assertIsDisplayed()
        row("number 11").performScrollTo().performClick().assertIsSelected()
        stage.press("Send answer")
        assertEquals(listOf(Answer.Picks(mapOf("loader" to Pick(setOf("o11"))))), answers)

        stage.fontScale = 2f
        show(LOADER)
        stage.screenshot("session-045-large")
        compose.onNodeWithText("Send answer").assertIsDisplayed()
        with(compose.density) {
            val close = stage.icon("Skip the question").fetchSemanticsNode().touchBoundsInRoot
            assertTrue(close.height.toDp() >= 48.dp)
        }
        show(THREE)
        stage.press("Next")
        stage.letStand()
        stage.screenshot("session-048-large")
        for (word in listOf("Back", "Next")) compose.onNodeWithText(word).assertIsDisplayed()
        show(IDLE)
        stage.screenshot("session-051-large")
        val draft = show(THREE, typed = OWN)
        draft.isWriting = true
        stage.screenshot("session-047-large")
        compose.onNodeWithText("1 of 3").assertIsDisplayed()
    }

    @Test
    fun onlyOnTheMac() {
        fun card(
            ask: Ask,
            count: Int = 1,
        ) = stage.show { OnlyOnMacCard(WaitingAsk(ask, Delivery.Waiting, NOW), count) }
        val note = "Answer this in Zeros on your Mac."
        card(Unknown("q", "chat", CLAUDE, "run", "Pick a frame on the canvas"))
        compose.onNodeWithText("Pick a frame on the canvas").assertIsDisplayed()
        compose.onNodeWithText(note).assertIsDisplayed()
        stage.buttons().assertCountEquals(0)
        stage.screenshot("session-066")
        card(Unknown("q", "chat", CLAUDE, "run", null), count = 2)
        compose.onNodeWithText("Claude Code needs an answer").assertIsDisplayed()
        stage.screenshot("session-066-unknown")

        val mac = OnlyOnMac("m", "chat", CLAUDE, "run", "open -a Simulator", "Shows the rows", "Studio", null, NOW)
        card(mac)
        for (word in listOf("Run a command on Studio", "$ open -a Simulator", "Shows the rows", note)) {
            compose.onNodeWithText(word).assertIsDisplayed()
        }
        stage.screenshot("session-066-command")
        card(mac.copy(computer = null, command = null, reason = null))
        compose.onNodeWithText("Run a command on your Mac").assertIsDisplayed()
        card(mac.copy(workspace = "Parity"))
        compose.onNodeWithText("Run a command in Parity").assertIsDisplayed()
        compose.onAllNodesWithText("Run a command on Studio").assertCountEquals(0)
    }

    private fun SemanticsNode.everything(): List<String> =
        config.map { "${it.key.name}: ${it.value}" } + children.flatMap { it.everything() }

    private companion object {
        val NOW: Instant = Instant.parse("2026-12-26T09:41:00Z")
        val CLAUDE = ServerValue.Known(AgentId.Claude)
        const val OWN = "The run stream, but only for rows that you can see"
        const val SECRET = "a made up secret"
        const val LONG = "What it would look like, in more words than anybody wants to read on a phone in the morning."

        fun option(
            id: String,
            label: String,
            description: String? = null,
            isRecommended: Boolean = false,
            isPreselected: Boolean = isRecommended,
        ) = Question.Option(
            id,
            label,
            description,
            null,
            isRecommended,
            isPreselected,
            isExclusive = false,
            link = null,
        )

        fun item(
            id: String,
            prompt: String,
            vararg options: Question.Option,
            several: Boolean = false,
            takesWords: Boolean = true,
            isSecret: Boolean = false,
        ) = Question.Item(
            id = id,
            prompt = prompt,
            header = null,
            options = options.toList(),
            takesSeveral = several,
            takesWords = takesWords,
            isSecret = isSecret,
            suggestion = null,
            takesEmptyWords = false,
            keepsBlanks = false,
        )

        fun question(vararg items: Question.Item) =
            Question("question", "chat", CLAUDE, "run", items.toList(), true, null, null, canDecline = false)

        val LOADER =
            question(
                item(
                    "loader",
                    "Which loader should a working row show?",
                    option("run", "Run stream", "The same as on the desktop", isRecommended = true),
                    option("puzzle", "Agent puzzle", "As it is today"),
                    option("logo", "The logo, then the run stream", "The logo while nothing happens"),
                ),
            )
        val PLACES =
            question(
                item(
                    "places",
                    "Where should the run stream show?",
                    option("home", "Working rows on Home", isPreselected = true),
                    option("pull", "Pull to refresh", isPreselected = true),
                    option("start", "The start of the app"),
                    option("chats", "The list of chats"),
                    several = true,
                ),
            )
        val THREE =
            question(
                LOADER.items[0],
                item(
                    "motion",
                    "What about people who turned off motion?",
                    option("rest", "The mark rests", "It stands still, in the same place", isRecommended = true),
                    option("word", "A word instead", "“Working”, without a mark"),
                ),
                item("push", "Push it when it is done?", option("yes", "Yes"), option("no", "No")),
            )
        val KEY = question(item("key", "Key for the upload", isSecret = true))
        val IDLE =
            question(
                item(
                    "idle",
                    "Should the old loader stay for idle rows?",
                    option("yes", "Yes, keep it", isRecommended = true),
                    option("no", "No, remove it"),
                ),
            ).copy(skipsAt = NOW.plusSeconds(42))
    }
}
