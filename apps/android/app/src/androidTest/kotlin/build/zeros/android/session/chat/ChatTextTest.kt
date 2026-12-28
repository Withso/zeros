package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.TouchInjectionScope
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTouchHeightIsEqualTo
import androidx.compose.ui.test.assertTouchWidthIsEqualTo
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.click
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performMouseInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pinch
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.test.withKeyDown
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.compose.ui.unit.width
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.above.HUGE_WORD
import build.zeros.android.useAppWindow
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.AnswerActions
import build.zeros.session.chat.AnswerText
import build.zeros.session.chat.FileScreen
import build.zeros.session.chat.FileState
import build.zeros.session.chat.PhotoScreen
import build.zeros.session.chat.Pictures
import build.zeros.session.chat.WideCode
import build.zeros.session.chat.WideTable
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** What touches, Copy and a screen reader do with the words of an answer and with what opens from them. */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class ChatTextTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val screens = StateRestorationTester(compose)
    private val clipboard = FakeClipboard()
    private val done = mutableListOf<Any>()
    private var pictures = Pictures { _, _ -> null }

    @Before
    fun useWindow() = compose.useAppWindow()

    private fun show(
        fontScale: Float = 1f,
        content: @Composable () -> Unit,
    ) = screens.setContent {
        DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale)) {
            CompositionLocalProvider(LocalClipboard provides clipboard) { ZerosTheme(content) }
        }
    }

    /** An answer in a page that moves up and down, as in a chat. */
    private fun answer(
        vararg blocks: Block,
        fontScale: Float = 1f,
        selection: SelectionState? = null,
    ) = show(fontScale) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
            AnswerText(blocks.toList(), AnswerActions(done::add, done::add, done::add, pictures), selection = selection)
        }
    }

    @Test
    fun aTapOnALinkOrAFileOpensIt() {
        val site = Target.Web("https://example.invalid/cases")
        val file = Target.File("docs/menu-rules.md", line = 7)
        answer(
            Block.Paragraph(listOf(Span("The list of cases", target = site), Span(" is long."))),
            Block.Paragraph(listOf(Span("menu-rules.md", target = file), Span(" has the rules."))),
            says("Only words."),
        )
        val end = compose.onNodeWithText("The list of cases is long.")
        end.performTouchInput { click(centerRight - Offset(5f, 0f)) }
        words("Only words.").performClick()
        assertEquals(emptyList<Any>(), done)
        end.performTouchInput { click(centerLeft + Offset(20f, 0f)) }
        words("menu-rules.md has the rules.").performTouchInput { click(centerLeft + Offset(20f, 0f)) }
        assertEquals(listOf(site, file), done)
        end.performFirstLinkClick()
        words("menu-rules.md has the rules.").performFirstLinkClick()
        assertEquals(listOf(site, file, site, file), done)
    }

    @Test
    fun aScreenReaderHearsHeadingsAndWhatIsDone() {
        answer(
            Block.Heading(1, listOf(Span("The plan"))),
            Block.Heading(4, listOf(Span("What is left"))),
            Block.Items(listOf(item("Read", isDone = true), item("Draw", isDone = false), item("Rest")), first = null),
        )
        words("The plan").assert(isHeading())
        words("What is left").assert(isHeading())
        words("Read").assert(hasStateDescription("Done")).assert(!isHeading())
        words("Draw").assert(hasStateDescription("Not done"))
        words("Rest").assert(!hasStateDescription("Done") and !hasStateDescription("Not done"))
    }

    @Test
    fun numbersGoOnWhereTheListBegins() {
        answer(Block.Items(listOf(item("Nine"), item("Ten"), item("Eleven")), first = 9))
        val rows = listOf("Nine" to "9.", "Ten" to "10.", "Eleven" to "11.")
        for ((text, number) in rows) words(text).assert(hasText(number))
        val starts = rows.map { (text) -> compose.onNodeWithText(text, useUnmergedTree = true).place().left }
        assertEquals(1, starts.distinct().size)
    }

    @Test
    fun copyTakesTheCodeAsItIs() {
        val code = "if ok {\n\tgo()   \n\n}" + " // on".repeat(300) + "\n".repeat(60) + "end"
        answer(Block.Code("swift", "$code\n"))
        compose.mainClock.autoAdvance = false
        button("Copy the code").performClick()
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        assertEquals(code, clipboard.text)
        button("Copied").assertIsDisplayed()
        compose.mainClock.advanceTimeBy(2_500)
        button("Copy the code").assertIsDisplayed()
    }

    @Test
    fun codeThatIsTooLongToCopySaysSo() {
        clipboard.isFull = true
        answer(Block.Code(null, "a"))
        compose.mainClock.autoAdvance = false
        button("Copy the code").performClick()
        compose.mainClock.advanceTimeByFrame()
        compose.mainClock.advanceTimeByFrame()
        button("Too long to copy").assertIsDisplayed()
    }

    @Test
    fun aCopiedTableIsATable() {
        answer(table("Check|Time", "a < b|4s", "Two\nlines|"))
        button("Copy the table").performClick()
        assertEquals("Check\tTime\na < b\t4s\nTwo lines\t", clipboard.text)
        val html = clipboard.html.orEmpty()
        assertTrue(html, html.startsWith("<table><tr><th>Check</th><th>Time</th></tr><tr><td>a &lt; b</td><td>4s</td>"))
        assertTrue(html, html.endsWith("</table>"))
    }

    @Test
    fun wideCodeAndTablesMoveInsideTheirBoxAndThePageStays() {
        answer(says("Before"), Block.Code("sh", "echo " + "long ".repeat(40)), bigTable(rows = 3, columns = 9))
        val page = words("Before").place()
        val moving = listOf(words("echo", substring = true), compose.onNodeWithText("0.0", useUnmergedTree = true))
        for (part in moving) {
            val before = part.place()
            part.performTouchInput { swipe(Offset(300f, centerY), Offset(20f, centerY)) }
            val after = part.place()
            assertTrue("$before $after", after.left < before.left - 50.dp)
            assertEquals(before.top, after.top)
            assertEquals(page, words("Before").place())
        }
    }

    @Test
    fun aTableWithTooManyColumnsSaysHowManyMoreItHas() {
        var columns by mutableStateOf(130)
        var isWide by mutableStateOf(false)
        show {
            val table = bigTable(rows = 2, columns)
            if (isWide) {
                WideTable(table, null, {}, {})
            } else {
                AnswerText(listOf(table), AnswerActions({}, {}, {}, pictures))
            }
        }

        fun cells(text: String) = compose.onAllNodesWithText(text, useUnmergedTree = true)
        for (view in listOf(false, true)) {
            isWide = view
            columns = 130
            cells("30 more columns").assertCountEquals(1)
            cells("…").assertCountEquals(2)
            for (word in listOf("30 more columns", "…")) {
                assertEquals(ZerosColors.fg3, layout(cells(word)[0]).layoutInput.style.color)
            }
            cells("Column 99").assertCountEquals(1)
            cells("Column 100").assertCountEquals(0)
            button("Copy the table").performClick()
            assertTrue(clipboard.text.orEmpty().endsWith("\t1.129"))
            columns = 101
            cells("1 more column").assertCountEquals(1)
            columns = 100
            cells("Column 99").assertCountEquals(1)
            compose.onNodeWithText("more column", substring = true, useUnmergedTree = true).assertDoesNotExist()
            cells("…").assertCountEquals(0)
        }
    }

    @Test
    fun aSmallTableFillsItsBox() {
        answer(table("Check|State|Took", "Lint|Passed|4s"))
        val row = words("Lint").place()
        assertEquals((compose.onRoot().place().width - 34.dp).value, row.width.value, 1f)
    }

    @Test
    fun theColumnsOfAWideTableStandApart() {
        val columns = List(8) { "Name $it" }.joinToString("|")
        answer(table(columns, columns.replace("Name", "Word")), table("Name a|Name b", "Word a|Word b"))

        fun gap(
            left: String,
            right: String,
        ) = (cell(right).left - cell(left).right).value
        assertEquals(48f, gap("Word 0", "Word 1"), 1f)
        assertEquals(24f, gap("Word a", "Word b"), 1f)
        // No word breaks for it.
        assertEquals(cell("Word a").height.value, cell("Word 0").height.value, .5f)
    }

    /** On most phones a dp isn't a whole number of pixels. */
    @Test
    fun noWordOfATableBreaksOnAnyPhone() {
        var density by mutableFloatStateOf(2f)
        val table = OpenedSamples.CHECKS
        show {
            CompositionLocalProvider(LocalDensity provides Density(density)) {
                AnswerText(listOf(table), AnswerActions({}, {}, {}, pictures))
            }
        }
        val texts = (listOf(table.head) + table.rows).flatten().map { cell -> cell.joinToString("") { it.text } }
        for (next in listOf(2f, 2.625f, 2.75f, 2.8125f, 3f, 3.5f)) {
            density = next
            for (text in texts.filter { it.isNotEmpty() }.distinct()) {
                val cells = compose.onAllNodesWithText(text, useUnmergedTree = true)
                assertEquals("$text at $next", 1, layout(cells[0]).lineCount)
            }
        }
    }

    @Test
    fun onlyAWordForAStateIsColored() {
        answer(table("Check|State", "a|Passed", "b| ok ", "c|Failed", "d|error", "e|Passed twice", "f|Waiting"))
        val colors = mapOf("Passed" to GREEN, " ok " to GREEN, "Failed" to RED, "error" to RED)
        for (word in listOf("Passed", " ok ", "Failed", "error", "Passed twice", "Waiting")) {
            val color = layout(compose.onNodeWithText(word, useUnmergedTree = true)).layoutInput.style.color
            assertEquals(word, colors[word] ?: ZerosColors.fg2, color)
        }
    }

    @Test
    fun longCodeAndTablesGoOnInTheWideScreen() {
        val code = Block.Code("kotlin", (1..312).joinToString("\n") { "line $it." })
        val table = bigTable(rows = 200, columns = 3)
        answer(code, table)
        words("line 40.", substring = true).assertExists()
        words("line 41.", substring = true).assertDoesNotExist()
        words("39.0", substring = true).assertExists()
        words("40.0", substring = true).assertDoesNotExist()
        val wide = compose.onAllNodes(hasContentDescription("Open wide"))
        wide.assertCountEquals(2)
        wide[0].assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp).performClick()
        wide[1].performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(listOf(code, table), done)
    }

    @Test
    fun aWideTableMovesWithOneFingerAndGrowsWithTwo() {
        show { WideTable(bigTable(rows = 80, columns = 12), "10:06", {}, { done += "close" }) }
        words("From the answer of 10:06").assertIsDisplayed()
        val before = cell("4.2")
        compose.onRoot().performTouchInput { swipe(center, center - Offset(150f, 0f)) }
        val moved = cell("4.2")
        assertTrue("$before $moved", moved.left < before.left - 40.dp && moved.top == before.top)
        compose.onRoot().performTouchInput { swipe(center, center - Offset(0f, 100f)) }
        assertTrue(cell("4.2").top < moved.top - 20.dp)
        val row = cell("9.4").top - cell("8.4").top
        compose.onRoot().performTouchInput { spread() }
        val largeRow = cell("9.4").top - cell("8.4").top
        assertTrue("$row $largeRow", largeRow > row * 1.5f)
        val large = cell("8.4")
        screens.emulateSavedInstanceStateRestore()
        assertEquals(large, cell("8.4"))
        button("Close").performClick()
        assertEquals(listOf("close"), done)
    }

    private fun cell(text: String) = compose.onNodeWithText(text, useUnmergedTree = true).place()

    @Test
    fun wideCodeHasAllItsLinesAndLaysOutOnlyAFew() {
        val code = (1..20_000).joinToString("\n") { "line $it." }
        show { WideCode(Block.Code(null, code), null, {}) }
        words("Code").assertIsDisplayed()
        words("line 1.").assertIsDisplayed()
        assertTrue(compose.onAllNodesWithText("line ", substring = true).fetchSemanticsNodes().size < 100)
        button("Copy the code").performClick()
        assertEquals(code, clipboard.text)
    }

    @Test
    fun aShortFileShowsItsWordsOnTheFirstFrame() {
        compose.mainClock.autoAdvance = false
        file(FileState.Words("one\ntwo", 7))
        button("Loading the file").assertDoesNotExist()
        words("  1   one").assertIsDisplayed()
    }

    @Test
    fun aLongFileLaysOutOnlyTheLinesOnTheScreen() {
        val text = (1..20_000).joinToString("\n") { if (it == 3) "row 3 " + "wide ".repeat(100) else "row $it" }
        file(FileState.Words(text, size = 4_096))
        val rows = compose.onAllNodesWithText("row ", substring = true)
        val first = compose.onAllNodesWithText("    1   row 1")
        compose.waitUntil(60_000) { first.fetchSemanticsNodes().any { it.layoutInfo.isPlaced } }
        words("    1   row 1").assertIsDisplayed()
        words("docs · 4 KB").assertIsDisplayed()
        assertTrue(rows.fetchSemanticsNodes().size < 100)
        compose.onRoot().performTouchInput { swipeLeft() }
        // The next lines are there before they are seen, and have no place until then.
        val starts = rows.fetchSemanticsNodes().filter { it.layoutInfo.isPlaced }.map { it.positionInRoot.x }
        assertEquals(starts.min(), starts.max(), 1f)
        assertTrue("$starts", starts.max() < -100)
        compose.onRoot().performTouchInput { swipeUp() }
        words("    1   row 1").assertDoesNotExist()
        assertTrue(rows.fetchSemanticsNodes().size < 100)
        button("Copy").performClick()
        assertEquals(text, clipboard.text)
        button("Share").performClick()
        button("Back").performClick()
        assertEquals(listOf("share", "back"), done)
    }

    @Test
    fun aFileThatIsNotThereSaysWhy() {
        val words =
            mapOf(
                FileState.Unreadable to "Couldn’t read this file",
                FileState.TooLarge to "This file is too large to show here",
                FileState.Asleep to "It is asleep",
            )
        var state by mutableStateOf<FileState>(FileState.Loading)
        show { FileScreen("a.md", "docs", state, {}, {}, asleep = "zeros · Asleep") { Text("It is asleep") } }
        button("Loading the file").assertIsDisplayed()
        for ((next, text) in words) {
            compose.runOnIdle { state = next }
            words(text).assertIsDisplayed()
            words(if (next == FileState.Asleep) "zeros · Asleep" else "docs").assertIsDisplayed()
            button("Copy").assertDoesNotExist()
            button("Share").assertDoesNotExist()
        }
    }

    @Test
    fun aPictureKeepsItsPlaceUntilItComes() {
        val picture = CompletableDeferred<ImageBitmap?>()
        pictures = Pictures { _, _ -> picture.await() }
        val block = Block.Picture("chart.png", "A chart")
        answer(block)
        button("A chart").assertHeightIsAtLeast(150.dp).performClick()
        assertEquals(emptyList<Any>(), done)
        picture.complete(ImageBitmap(200, 100))
        button("A chart").assertWidthIsEqualTo(200.dp).assertHeightIsEqualTo(100.dp).performClick()
        assertEquals(listOf(block), done)
    }

    @Test
    fun aPhotoGrowsAndOnlyASmallOneIsPulledAway() {
        photos()
        val photo = button("First")
        val small = photo.place()
        compose.onRoot().performTouchInput { doubleClick(center) }
        val large = photo.place()
        assertTrue("$small $large", large.left < small.left - 200.dp)
        compose.onRoot().performTouchInput { swipeDown(centerY, bottom - 50f) }
        assertTrue(photo.place().top > large.top + 50.dp)
        compose.onRoot().performTouchInput { swipeLeft() }
        words("1 of 2").assertIsDisplayed()
        compose.onRoot().performTouchInput { doubleClick(center) }
        assertEquals(small, photo.place())
        compose.onRoot().performTouchInput { spread() }
        assertTrue(photo.place().left < small.left - 100.dp)
        compose.onRoot().performTouchInput { doubleClick(center) }
        compose.onRoot().performTouchInput { swipe(center, center + Offset(0f, 60f), durationMillis = 1_000) }
        assertEquals(small, photo.place())
        assertEquals(emptyList<Any>(), done)
        compose.onRoot().performTouchInput { swipeDown(centerY, bottom - 50f) }
        compose.waitForIdle()
        assertEquals(listOf("close"), done)
    }

    @Test
    fun theNextPhotoIsASwipeAwayAndCanBeSavedAndShared() {
        photos()
        compose.onRoot().performTouchInput { swipeLeft() }
        words("2 of 2").assertIsDisplayed()
        button("Second").assertIsDisplayed()
        for (choice in listOf("Save", "Share")) {
            button("More").performClick()
            words(choice).performClick()
        }
        assertEquals(listOf("save Second", "share Second"), done)
        button("Close").performClick()
        assertEquals("close", done.last())
    }

    @Test
    fun codeKeepsItsGroundOnItsLine() {
        var width by mutableStateOf(0.dp)
        val spans = listOf(Span("If it looks too fast, "), Span("beat", isCode = true), Span(" is the only number."))
        show {
            Box(Modifier.width(width)) {
                AnswerText(listOf(Block.Paragraph(spans)), AnswerActions(done::add, done::add, done::add, pictures))
            }
        }
        val words = compose.onNodeWithText("is the only number", substring = true)
        for (step in 0..200) {
            compose.runOnIdle { width = 120.dp + 1.dp * step }
            val layout = layout(words)
            val text = layout.layoutInput.text.text
            val ground = text.indexOf("fast, ") + "fast, ".length..<text.indexOf(" is the")
            assertEquals("$width", 1, ground.map(layout::getLineForOffset).distinct().size)
        }
    }

    @Test
    fun selectedWordsAreCopiedOverSeveralParagraphs() {
        val selection = SelectionState()
        answer(
            Block.Paragraph(listOf(Span("Look at "), Span("PuzzleGlyph", isCode = true), Span(" first."))),
            says("Then rest."),
            selection = selection,
        )
        words("Then rest.").performMouseInput { doubleClick() }
        compose.runOnIdle { selection.selectAll() }
        words("Then rest.").performKeyInput { withKeyDown(Key.CtrlLeft) { pressKey(Key.C) } }
        assertEquals("Look at PuzzleGlyph first.\nThen rest.", clipboard.text)
    }

    @Test
    fun nothingIsCutInTheLargestSize() {
        val name = "a-file-with-a-name-that-is-much-longer-than-a-line.md"
        answer(
            Block.Heading(1, listOf(Span("A heading that needs more than one line"))),
            Block.Paragraph(listOf(Span("See "), Span(name, target = Target.File(name)), Span(" for more."))),
            Block.Items(listOf(item("Ticked words that need more than one line", isDone = true)), first = null),
            Block.Items(listOf(item("The last of a thousand")), first = 1_000),
            table("Check|State", "Unit tests|Passed"),
            fontScale = 2f,
        )
        val sign = layout(words("See $name for more."))
        val place = sign.placeholderRects.single()!!
        assertTrue("$place", place.right <= sign.size.width && place.bottom <= sign.size.height)
        val line = layout(compose.onNodeWithText("Passed", useUnmergedTree = true)).size.height
        assertTrue("$place $line", place.height > 2 * line)
        val root = compose.onRoot().place()
        for (text in listOf("A heading", "Ticked", "The last", "1000.", "Unit tests", "Passed")) {
            val node = compose.onNodeWithText(text, substring = true, useUnmergedTree = true)
            assertFalse(text, layout(node).hasVisualOverflow)
            assertTrue(text, node.place().right <= root.right)
        }
    }

    @Test
    fun aVeryLongWordIsBroken() {
        answer(
            says(HUGE_WORD),
            Block.Paragraph(listOf(Span(HUGE_WORD, isCode = true))),
            Block.Paragraph(HUGE_WORD.take(20_000).map { Span("$it", isStrong = it == 'a') }),
            Block.Paragraph(listOf(Span(HUGE_WORD, target = Target.File("a.md")))),
            Block.Code(HUGE_WORD, HUGE_WORD),
            Block.Picture("missing.png", HUGE_WORD),
            table("Check|State", "$HUGE_WORD|Passed"),
            says("The end"),
        )
        val texts =
            compose
                .onAllNodesWithText("a,b;", substring = true, useUnmergedTree = true)
                .fetchSemanticsNodes()
                .flatMap { it.config[SemanticsProperties.Text] }
        // Each of the seven, and the file once more in its sign.
        assertEquals(8, texts.count { it.length >= 20_000 })
        // Beside such a part can stand the place around code, or the sign that a line goes on.
        val longest = texts.flatMap { it.split('\u200A') }.maxOf { it.length }
        assertTrue("$longest", longest <= 1_002)
    }

    @Test
    fun aVeryLongWordIsCopiedAsItIs() {
        val selection = SelectionState()
        val parts = listOf("a", "b", "c", "d").map { it.repeat(700) }
        val spans =
            parts.mapIndexed { index, part -> Span(part, isStrong = index == 1, isCode = index == 2) }
        answer(Block.Paragraph(spans), says("Then rest."), selection = selection)
        words("Then rest.").performMouseInput { doubleClick() }
        compose.runOnIdle { selection.selectAll() }
        words("Then rest.").performKeyInput { withKeyDown(Key.CtrlLeft) { pressKey(Key.C) } }
        assertEquals(parts.joinToString("") + "\nThen rest.", clipboard.text)
    }

    @Test
    fun hugePartsAreDrawnToo() {
        val long = "word".repeat(50_000)
        var nested: Block = says("Deep inside")
        repeat(30) {
            nested =
                if (it % 2 == 0) Block.Quote(listOf(nested)) else Block.Items(listOf(Item(listOf(nested))), null)
        }
        answer(
            nested,
            Block.Code(long, long),
            bigTable(rows = 1, columns = 2_000),
            table("Check", long),
            Block.Table(emptyList(), emptyList()),
            Block.Items(emptyList(), first = Int.MAX_VALUE),
            Block.Items(listOf(item("a"), item("b")), first = Int.MAX_VALUE),
            Block.Paragraph(emptyList()),
            says(long),
            says("The end"),
        )
        words("Deep inside").assertExists()
        words("2147483648.").assertExists()
        words("The end").assertExists()
    }

    private fun file(state: FileState) =
        show { FileScreen("menu-rules.md", "docs", state, { done += "share" }, { done += "back" }) {} }

    private fun photos() {
        pictures = Pictures { _, _ -> ImageBitmap(400, 600) }
        val shown = listOf("First", "Second").map { Block.Picture("$it.png", it) }
        show {
            PhotoScreen(
                photos = shown,
                first = 0,
                pictures = pictures,
                onSave = { done += "save ${it.description}" },
                onShare = { done += "share ${it.description}" },
                onClose = { done += "close" },
            )
        }
    }

    private fun words(
        text: String,
        substring: Boolean = false,
    ) = compose.onNodeWithText(text, substring)

    private fun button(label: String) = compose.onNodeWithContentDescription(label)

    private fun TouchInjectionScope.spread() {
        val near = Offset(40f, 0f)
        pinch(center - near, center - near * 2f, center + near, center + near * 2f)
    }

    private fun SemanticsNodeInteraction.place(): DpRect = getUnclippedBoundsInRoot()

    private fun layout(node: SemanticsNodeInteraction): TextLayoutResult {
        val results = mutableListOf<TextLayoutResult>()
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(results)) }
        return results.single()
    }

    private companion object {
        val GREEN: Color = ZerosColors.greenText
        val RED: Color = ZerosColors.redText

        fun says(text: String) = Block.Paragraph(listOf(Span(text)))

        fun item(
            text: String,
            isDone: Boolean? = null,
        ) = Item(listOf(says(text)), isDone)

        fun table(vararg lines: String): Block.Table {
            val rows = lines.map { line -> line.split("|").map { listOf(Span(it)) } }
            return Block.Table(rows.first(), rows.drop(1))
        }

        /** Every cell says where it stands: "4.2" is in the fifth row and the third column. */
        fun bigTable(
            rows: Int,
            columns: Int,
        ) = Block.Table(
            List(columns) { listOf(Span("Column $it")) },
            List(rows) { row -> List(columns) { listOf(Span("$row.$it")) } },
        )
    }
}
