package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredHeight
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PixelMap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.toSize
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.chat.ChatSamples.asked
import build.zeros.android.session.chat.ChatSamples.end
import build.zeros.android.session.chat.ChatSamples.group
import build.zeros.android.session.chat.ChatSamples.messages
import build.zeros.android.session.chat.ChatSamples.paragraph
import build.zeros.android.session.chat.ChatSamples.said
import build.zeros.android.session.chat.ChatSamples.turns
import build.zeros.android.useAppWindow
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Span
import build.zeros.core.turns.Activity
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Said
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.AnswerActions
import build.zeros.session.chat.AnswerText
import build.zeros.session.chat.ChatMessages
import build.zeros.session.chat.ChatScreens
import build.zeros.session.chat.HelperScreen
import build.zeros.session.chat.OpenedChat
import build.zeros.session.chat.Pictures
import build.zeros.session.chat.rememberOpenedChat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** A long answer is drawn in parts, and nobody should see that. */
@RunWith(AndroidJUnit4::class)
class SaidPartsTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val chat = FakeChat()

    private fun show(content: @Composable () -> Unit) {
        compose.useAppWindow()
        compose.setContent {
            ZerosTheme { Box(Modifier.fillMaxSize().background(ZerosColors.bg1)) { content() } }
        }
        compose.waitForIdle()
    }

    private fun show(vararg items: ChatItem) {
        chat.state = messages(*items)
        show {
            chat.Content(Modifier.padding(top = TOP.dp, bottom = 78.dp))
            chat.Menu()
        }
    }

    private fun update(vararg items: ChatItem) {
        chat.state = messages(*items)
        compose.waitForIdle()
    }

    private fun words(text: String) = paragraph(Span(text))

    private fun list(
        count: Int,
        first: Int? = null,
        isDone: (Int) -> Boolean? = { null },
    ) = Block.Items(List(count) { Item(listOf(words("Entry $it.")), isDone(it)) }, first)

    private fun paragraphs(count: Int) = Array(count) { words("Part $it. ${"It has some more words. ".repeat(6)}") }

    private fun text(part: String) = compose.onNodeWithText(part, substring = true)

    private fun top(part: String) = text(part).getUnclippedBoundsInRoot().top.value

    /** The list makes the next lines before they are seen. Until then they have no place. */
    private fun isThere(part: String) =
        compose.onAllNodesWithText(part, substring = true).fetchSemanticsNodes().any { it.layoutInfo.isPlaced }

    /** The finger moves this many pixels of the design down, so the person reads further up. */
    private fun scrollUp(distance: Float) {
        compose.onNode(hasScrollToIndexAction()).performSemanticsAction(SemanticsActions.ScrollBy) { scroll ->
            assertTrue(scroll(0f, -distance * compose.density.density))
        }
        compose.waitForIdle()
    }

    /** Moves the list up to this line, until it stands at [place]. */
    private fun bring(
        part: String,
        place: Float,
    ) {
        repeat(MOST) { if (!isThere(part)) scrollUp(400f) }
        scrollUp(place - top(part))
        assertEquals(place, top(part), 1f)
    }

    private fun tap(label: String) {
        compose.onNodeWithText(label).performClick()
        compose.waitForIdle()
    }

    private fun hold(part: String) {
        text(part).performTouchInput { longClick(Offset(20.dp.toPx(), 10.dp.toPx())) }
        compose.waitForIdle()
    }

    /** The upper edge of the field. */
    private val areaEnd get() = (compose.onRoot().getUnclippedBoundsInRoot().height - 78.dp).value

    private fun picture() = compose.onRoot().captureToImage().toPixelMap()

    private fun PixelMap.at(
        x: Float,
        y: Float,
    ): Color = this[(x * compose.density.density).toInt(), (y * compose.density.density).toInt()]

    /** All texts from top to bottom, and where they stand below the first one. */
    private fun places(): List<Pair<String, Rect>> {
        val texts =
            compose
                .onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Text), useUnmergedTree = true)
                .fetchSemanticsNodes()
                .map { it.config[SemanticsProperties.Text].joinToString() to Rect(it.positionInRoot, it.size.toSize()) }
        val first = texts.minOf { it.second.top }
        return texts.map { (text, place) -> text to place.translate(0f, -first) }
    }

    // How it looks

    @Test
    fun aLongAnswerLooksAsIfItWereDrawnInOnePiece() {
        val blocks =
            listOf(
                Block.Heading(2, listOf(Span("The plan"))),
                *paragraphs(7),
                // The numbers get a digit more in a part further down.
                list(75, first = 40),
                Block.Quote(paragraphs(2).toList()),
                Block.Code("sh", "pnpm test"),
                // Only a part further down has a box.
                list(60) { if (it > 50) it % 2 == 0 else null },
                *paragraphs(25),
                Block.Table(listOf(listOf(Span("Check"))), listOf(listOf(listOf(Span("Passed"))))),
                list(3),
            )
        val answer = said("The plan", *blocks.toTypedArray())
        val nothing = AnswerActions({}, {}, {}, Pictures { _, _ -> null })
        var isWhole by mutableStateOf(true)
        chat.state = messages(answer)
        show {
            // So high that all of it is there.
            Box(Modifier.requiredHeight(9_000.dp).fillMaxWidth(), Alignment.TopStart) {
                if (isWhole) {
                    AnswerText(blocks, nothing, Modifier.fillMaxWidth().padding(horizontal = 16.dp))
                } else {
                    chat.Content()
                }
            }
        }
        val whole = places()
        isWhole = false
        compose.waitForIdle()
        val parts = compose.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsActions.OnLongClick))
        assertTrue(parts.fetchSemanticsNodes().size >= 6)
        val numbers = places().map { it.first }.filter { it.matches(Regex("\\d+\\.")) }
        assertEquals((40 until 115).map { "$it." }, numbers)
        assertEquals(whole.joinToString("\n"), places().joinToString("\n"))
    }

    @Test
    fun onlyWhatIsNearTheScreenIsLaidOut() {
        val answer = said("long", *paragraphs(400), list(2_000), *paragraphs(400))
        show(answer, end(answer))
        repeat(3) {
            val laidOut = compose.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Text))
            val count = laidOut.fetchSemanticsNodes().size
            assertTrue("$count texts", count in 5..150)
            scrollUp(20_000f)
        }
    }

    @Test
    fun aLongListIsEvenWhileItIsScrolled() {
        show(said("long", *paragraphs(30), list(400, first = 1), *paragraphs(30)))
        bring("Entry 399.", 700f)
        var last = 399
        repeat(12) {
            assertEven((last - 20..last).map { top("Entry $it.") })
            last -= 20
            scrollUp(20 * 28f)
        }
    }

    @Test
    fun thePageOfAHelperLaysOutOnlyWhatIsNearTheScreen() {
        val helper = SheetSamples.speed.copy(items = listOf(said("long", list(2_000, first = 1))))
        val nothing = AnswerActions({}, {}, {}, Pictures { _, _ -> null })
        show {
            HelperScreen(helper, "Working rows", {}) { AnswerText((it as Said).blocks, nothing) }
        }
        assertTrue(isThere("Entry 0."))
        val count = compose.onAllNodesWithText("Entry", substring = true).fetchSemanticsNodes().size
        assertTrue("$count entries", count < 150)
        val first = compose.onNodeWithText("Entry 0.", useUnmergedTree = true).getUnclippedBoundsInRoot()
        // There is room for the number 2000 from the first part on.
        assertTrue("${first.left}", first.left > 30.dp)
        scrollUp(-800f)
        assertEven((32..51).map { top("Entry $it.") })
    }

    /** Each line stands as far from the next as all others. */
    private fun assertEven(lines: List<Float>) {
        val gaps = lines.zipWithNext { above, below -> below - above }
        assertEquals("$gaps", 28f, gaps.first(), .5f)
        assertEquals("$gaps", gaps.min(), gaps.max(), .01f)
    }

    // While it grows

    @Test
    fun anAnswerThatGrowsIsFollowedAndPushesNothingAway() {
        val before = turns(3).toTypedArray()
        val grown = { count: Int -> said("new", *paragraphs(count), id = "new") }
        show(*before, grown(17))
        for (count in 18..45) {
            update(*before, grown(count))
            val end = text("Part ${count - 1}.").getUnclippedBoundsInRoot().bottom.value
            assertEquals("Part ${count - 1}", areaEnd - 12f, end, 1f)
        }
        bring("Part 41.", 500f)
        for (count in 46..90) {
            update(*before, grown(count))
            assertEquals("$count", 500f, top("Part 41."), 1f)
        }
    }

    @Test
    fun aNewPartOfAnAnswerIsThereAtOnce() {
        val grown = { count: Int -> said("new", *paragraphs(count), id = "new") }
        show(asked("question"), grown(20))
        compose.mainClock.autoAdvance = false
        compose.runOnIdle { chat.state = messages(asked("question"), grown(21)) }
        repeat(3) {
            compose.waitForIdle()
            compose.mainClock.advanceTimeByFrame()
        }
        assertEquals(brightest("Part 19."), brightest("Part 20."), .05f)
    }

    private fun brightest(part: String): Float {
        val pixels = text(part).captureToImage().toPixelMap()
        return (0 until pixels.width).maxOf { x -> (0 until pixels.height).maxOf { pixels[x, it].luminance() } }
    }

    // What belongs to all of it

    @Test
    fun theMenuOfEveryPartIsTheMenuOfTheAnswer() {
        chat.canBranch = true
        val answer = said("All of it", *paragraphs(70))
        show(asked("question"), answer, end(answer), asked("next"))
        for (part in listOf("Part 65.", "Part 45.", "Part 5.")) {
            bring(part, 400f)
            for (row in listOf("Copy", "Share", "Side chat from here", "Details")) {
                hold(part)
                tap(row)
            }
            val expected =
                listOf("copy All of it", "share All of it", "branch All of it", "details of end of All of it")
            assertEquals(part, expected, chat.calls)
            chat.calls.clear()
        }
    }

    @Test
    fun theWordsOfThePartThatWasHeldCanBeSelected() {
        show(said("All of it", *paragraphs(70)))
        bring("Part 40.", 400f)
        assertFalse(isSelected("Part 39.") || isSelected("Part 40."))
        hold("Part 40.")
        tap("Select text")
        assertTrue(isSelected("Part 40."))
        assertFalse(isSelected("Part 39."))
        text("Part 39.").performTouchInput { click() }
        compose.waitForIdle()
        assertFalse(isSelected("Part 40."))
    }

    /** Selected words have another ground than the page. */
    private fun isSelected(part: String): Boolean {
        val pixels = text(part).captureToImage().toPixelMap()
        val same =
            (0 until pixels.width).sumOf { x ->
                (0 until pixels.height).count { pixels[x, it] == ZerosColors.bg1 }
            }
        return same < pixels.width * pixels.height / 2
    }

    @Test
    fun theGroundOfTheMenuLiesBehindAllThatIsSeen() {
        val work = group(Activity.Ran to 2)
        show(*turns(3).toTypedArray(), work, said("All of it", *paragraphs(60)), asked("next"))

        fun grounds(): List<Float> {
            val picture = picture()
            return (0..areaEnd.toInt()).map { it + .5f }.filter { picture.at(8f, it) == ZerosColors.bg3 }
        }
        assertEquals(emptyList<Float>(), grounds())
        // In the middle of it, across the border of two parts. The upper edge is soft.
        bring("Part 40.", 400f)
        hold("Part 40.")
        val middle = grounds()
        assertTrue("${middle.first()}", middle.first() in TOP.toFloat()..TOP + 26f)
        assertEquals(areaEnd, middle.last(), 1f)
        assertEquals(middle.size, (middle.last() - middle.first()).toInt() + 1)
        compose.onRoot().performTouchInput { click(Offset(2.dp.toPx(), 2.dp.toPx())) }
        compose.waitForIdle()
        // At its beginning, with the line of work before it.
        bring("Part 0.", 300f)
        hold("Part 0.")
        val start = grounds()
        assertEquals(top("Ran 2 commands"), start.first(), 2f)
        assertEquals(areaEnd, start.last(), 1f)
        assertEquals(start.size, (start.last() - start.first()).toInt() + 1)
    }

    @Test
    fun theUpperEdgeIsAsSoftBetweenTwoPartsAsInsideOfOne() {
        show(said("All of it", *paragraphs(70)))
        val (inside, between) =
            listOf("Part 41.", "Part 40.").map { part ->
                bring(part, TOP + 2f)
                val picture = picture()
                (16 until 200).maxOf { x -> (TOP + 2 until TOP + 24).maxOf { picture.at(x + 0f, it + 0f).luminance() } }
            }
        assertEquals(inside, between, .02f)
    }

    @Test
    fun aGoalIsTheBeginningOfAnAnswerAndAllOfItIsLit() {
        lateinit var opened: OpenedChat
        // So short that the first part doesn't fill the screen.
        val answer = said("long", *Array(60) { words("Part $it.") }, id = "goal")
        val state = messages(*turns(20).toTypedArray(), answer, *turns(20, from = 20).toTypedArray())
        show {
            opened = rememberOpenedChat("chat", EmptyWorkspace, FakeChat(), clock = { ChatSamples.NOW })
            opened.state = state
            ChatScreens(opened, "A chat", asleep = {}) { ChatMessages(opened, PaddingValues()) }
        }
        compose.mainClock.autoAdvance = false
        compose.runOnIdle { opened.goTo("goal") }
        repeat(20) {
            compose.waitForIdle()
            compose.mainClock.advanceTimeByFrame()
        }
        text("Part 0.").assertIsDisplayed()
        assertTrue("${top("Part 0.")}", top("Part 0.") < 40)
        text("Part 21.").assertIsDisplayed()
        val picture = picture()
        for (y in 30 until areaEnd.toInt() + 76 step 5) assertEquals("$y", ZerosColors.bg3, picture.at(8f, y.toFloat()))
    }

    private companion object {
        /** The upper edge of the messages. */
        const val TOP = 100
        const val MOST = 60
    }
}
