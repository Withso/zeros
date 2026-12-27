package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTouchHeightIsEqualTo
import androidx.compose.ui.test.assertTouchWidthIsEqualTo
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.useAppWindow
import build.zeros.core.turns.Background
import build.zeros.core.turns.BackgroundTask
import build.zeros.core.turns.Helper
import build.zeros.core.turns.Now
import build.zeros.core.turns.Said
import build.zeros.core.turns.Step
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.BackgroundCard
import build.zeros.session.chat.HelperCard
import build.zeros.session.chat.HelperScreen
import build.zeros.session.chat.TaskOutput
import build.zeros.session.chat.TaskScreen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HelpersTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private var fontScale by mutableFloatStateOf(1f)
    private var time = SheetSamples.NOW
    private val done = mutableListOf<String>()
    private val clipboard = FakeClipboard()

    private val preview =
        BackgroundTask("dev", "pnpm dev", "pnpm dev --open", SheetSamples.NOW - 250_000, hasOutput = true)
    private val watch = BackgroundTask("ci", "Watching the CI run", null, SheetSamples.NOW - 92_000)

    private fun show(content: @Composable () -> Unit) {
        compose.useAppWindow()
        compose.setContent {
            DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale)) {
                CompositionLocalProvider(LocalClipboard provides clipboard) { ZerosTheme(content) }
            }
        }
    }

    private fun advance(milliseconds: Long) {
        compose.waitForIdle()
        time += milliseconds
        compose.mainClock.advanceTimeBy(milliseconds)
    }

    @Test
    fun severalHelpersAreCountedAndEachOpens() {
        var helpers by mutableStateOf(SheetSamples.four)
        show { HelperCard(helpers, { done += it }) { time } }
        compose.onNodeWithText("4 helper agents").assertIsDisplayed()
        compose.onNodeWithText("1 done, 2 work, 1 failed").assertIsDisplayed()
        compose.onNodeWithText("Accessibility").performClick()
        compose.onNodeWithText("Wording").performClick()
        assertEquals(listOf("accessibility", "wording"), done)

        helpers = helpers.map { it.copy(state = Step.State.Stopped, endedAt = time) }
        compose.onNodeWithText("4 stopped").assertIsDisplayed()
        helpers = helpers.take(1)
        compose.onNodeWithText("Correctness").assertIsDisplayed()
        compose.onNodeWithText("1 helper agent").assertDoesNotExist()
    }

    @Test
    fun aHelperSaysWhatItDoesAndHowItEnded() {
        var helper by mutableStateOf(SheetSamples.speed)
        show { HelperCard(listOf(helper), {}) { time } }

        fun assertRow(
            words: String,
            state: String,
            time: String?,
        ) {
            compose
                .onNode(hasText("Speed") and hasStateDescription(state))
                .assert(hasText(words))
                .assert(if (time == null) !hasText("s", substring = false) else hasText(time))
        }
        assertRow("Reading PuzzleGlyph.swift", "Working", "1m 12s")
        advance(1_000)
        assertRow("Reading PuzzleGlyph.swift", "Working", "1m 13s")
        helper = helper.copy(line = Helper.Line.Doing(Now.Thinking))
        assertRow("Thinking", "Working", "1m 13s")
        helper = helper.copy(line = Helper.Line.Doing(Now.Writing))
        assertRow("Writing its answer", "Working", "1m 13s")
        helper = helper.copy(line = Helper.Line.Doing(Now.MakingRoom))
        assertRow("Compacting…", "Working", "1m 13s")
        helper = helper.copy(line = Helper.Line.Doing(Now.WaitingForTasks))
        assertRow("Waiting for background tasks", "Working", "1m 13s")
        helper = helper.copy(line = Helper.Line.Doing(Now.WaitingForHelpers(1)))
        assertRow("Waiting for 1 helper", "Working", "1m 13s")
        helper = helper.copy(line = null)
        assertRow("Working", "Working", "1m 13s")

        helper = helper.copy(state = Step.State.Done, endedAt = helper.startedAt + 48_000)
        assertRow("Done", "Done", "48s")
        helper = helper.copy(line = Helper.Line.Said("No problems found"))
        assertRow("No problems found", "Done", "48s")
        helper = helper.copy(state = Step.State.Failed, line = Helper.Line.Said("Couldn’t find the folder"))
        assertRow("Couldn’t find the folder", "Failed", "48s")
        helper = helper.copy(state = Step.State.Stopped, line = null)
        assertRow("Stopped", "Stopped", "48s")
        helper = helper.copy(endedAt = null)
        compose.onNode(hasText("Speed")).assert(!hasText("4", substring = true) and !hasText("1m", substring = true))
    }

    @Test
    fun thePageOfAHelperBeginsWithItsTaskAndDrawsOnlyWhatIsSeen() {
        fun said(number: Int) = Said("$number", "Message $number", emptyList(), time)
        var helper by mutableStateOf(SheetSamples.speed.copy(task = "Be quick", items = List(300, ::said)))
        val list = LazyListState()
        show {
            HelperScreen(helper, "Working rows", { done += "back" }, state = list) { Text((it as Said).text) }
        }
        compose.onNodeWithText("Helper of Working rows").assertIsDisplayed()
        compose.onNodeWithText("Be quick").assertIsDisplayed()
        compose.onNodeWithText("Message 0").assertIsDisplayed()
        val drawn = compose.textsWith("Message").size
        assertTrue("$drawn messages are drawn", drawn < 60)
        compose.onNodeWithContentDescription("Back").performClick()
        assertEquals(listOf("back"), done)

        // At its beginning the page stays where it is, and at its end it follows.
        helper = helper.copy(items = List(301, ::said))
        compose.onNodeWithText("Be quick").assertIsDisplayed()
        compose.runOnIdle { list.requestScrollToItem(301) }
        compose.onNodeWithText("Message 300").assertIsDisplayed()
        helper = helper.copy(items = List(320, ::said))
        compose.onNodeWithText("Message 319").assertIsDisplayed()

        helper = helper.copy(task = " ", items = emptyList())
        compose.onNodeWithText("Speed").assertIsDisplayed()
    }

    @Test
    fun aLongTaskLooksLikeOneBoxAndIsLaidOutInPieces() {
        // Many lines, and then a single long one.
        val lines = List(2_000) { "Task$it of many" }.joinToString("\n")
        val task = lines + List(3_000) { "Task$it" }.joinToString(" ", prefix = "\n\n")
        val list = LazyListState()
        show { HelperScreen(SheetSamples.speed.copy(task = task, items = emptyList()), "Rows", {}, state = list) {} }
        val laidOut = compose.textsWith("Task").sumOf { it.length }
        assertTrue("$laidOut of ${task.length} letters", laidOut < 6_000)

        val pieces = mutableSetOf<String>()
        for (index in 0 until compose.runOnIdle { list.layoutInfo.totalItemsCount }) {
            compose.runOnIdle { list.requestScrollToItem(index) }
            pieces += compose.textsWith("Task")
        }
        assertEquals(task.filterNot(Char::isWhitespace), pieces.joinToString("").filterNot(Char::isWhitespace))
        assertTrue("whole words", pieces.all { it.trimStart().startsWith("Task") })

        // The border of two pieces, in the middle of the screen.
        compose.runOnIdle { list.requestScrollToItem(1, scrollOffset = -400) }
        val (above, below) = pieces.take(2).map { compose.onNodeWithText(it).getUnclippedBoundsInRoot() }
        assertEquals(above.bottom, below.top)
        val picture = compose.onRoot().captureToImage().toPixelMap()
        val density = compose.density.density
        for (y in (100 * density).toInt() until picture.height) {
            assertEquals("$y", ZerosColors.bg3, picture[(24 * density).toInt(), y])
            assertEquals("$y", ZerosColors.border2.compositeOver(ZerosColors.bg3), picture[(16 * density).toInt(), y])
        }
    }

    @Test
    fun theCardAboveTheFieldFoldsToOneLine() {
        var background by mutableStateOf(Background(tasks = listOf(preview, watch)))
        var isOpen by mutableStateOf(true)
        show { BackgroundCard(background, isOpen, { isOpen = !isOpen }, {}, {}, {}) { time } }
        compose
            .onNodeWithText("2 background tasks")
            .assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Collapse))
            .performClick()
        compose.onNodeWithText("pnpm dev").assertDoesNotExist()
        compose
            .onNodeWithText("2 background tasks")
            .assert(SemanticsMatcher.keyIsDefined(SemanticsActions.Expand))
            .performClick()
        compose.onNodeWithText("pnpm dev").assertIsDisplayed()

        background = Background(listOf(SheetSamples.speed))
        compose.onNodeWithText("1 background agent").assertIsDisplayed()
        background = Background(listOf(SheetSamples.speed, SheetSamples.accessibility), listOf(preview))
        compose.onNodeWithText("2 background agents, 1 task").assertIsDisplayed()
        background = Background()
        compose.onNodeWithText("background", substring = true).assertDoesNotExist()
    }

    @Test
    fun everyRowOfTheCardDoesItsOwn() {
        var stopping by mutableStateOf(emptySet<String>())
        val background = Background(listOf(SheetSamples.speed), listOf(preview, watch))
        show {
            BackgroundCard(
                background = background,
                isOpen = true,
                onToggle = { done += "fold" },
                onHelper = { done += "helper $it" },
                onTask = { done += "task $it" },
                onStop = { done += "stop $it" },
                stopping = stopping,
                now = { time },
            )
        }
        compose.onNodeWithText("Speed").performClick()
        compose.onNodeWithText("pnpm dev").performClick()
        val stop = compose.onNodeWithContentDescription("Stop pnpm dev")
        stop.assertTouchHeightIsEqualTo(48.dp).assertTouchWidthIsEqualTo(48.dp).performClick()
        compose.onNodeWithContentDescription("Stop Watching the CI run").performClick()
        assertEquals(listOf("helper speed", "task dev", "stop dev", "stop ci"), done)
        // What a watch printed can't be read, so its row opens nothing.
        compose.onNodeWithText("Watching the CI run").assertHasNoClickAction()

        stopping = setOf("dev")
        stop.assertDoesNotExist()
        compose.onNodeWithContentDescription("Stopping pnpm dev").assertIsDisplayed().assertHasNoClickAction()
        compose.onNodeWithContentDescription("Stop Watching the CI run").assertHasClickAction()
    }

    @Test
    fun aTaskThatIsAWholeScriptStaysShort() {
        val script = List(300) { "echo line $it" }.joinToString("\n")
        fontScale = 2f
        show { BackgroundCard(Background(tasks = listOf(preview.copy(name = script))), true, {}, {}, {}, {}) { time } }
        val name = compose.onNodeWithText("echo line 0", substring = true).getUnclippedBoundsInRoot()
        assertTrue("${name.height}", name.height < 260.dp)
        val stop = compose.onNodeWithContentDescription("Stop echo line 0", substring = true).assertHasClickAction()
        val spoken = stop.fetchSemanticsNode().config[SemanticsProperties.ContentDescription].single()
        assertTrue(spoken, spoken.length < 100 && spoken.endsWith("…"))
    }

    @Test
    fun aTaskCountsWhileItRunsAndThenSaysHowItEnded() {
        var task by mutableStateOf(preview)
        show { BackgroundCard(Background(tasks = listOf(task)), true, {}, {}, {}, {}) { time } }
        compose.onNodeWithText("pnpm dev").assert(hasText("4m 10s"))
        advance(2_000)
        compose.onNodeWithText("pnpm dev").assert(hasText("4m 12s"))
        val words =
            mapOf(Step.State.Done to "Ended", Step.State.Failed to "Failed", Step.State.Stopped to "Stopped")
        for ((state, word) in words) {
            task = preview.copy(state = state, endedAt = time)
            compose.onNodeWithText("pnpm dev").assert(hasText(word))
            compose.onNodeWithContentDescription("Stop pnpm dev").assertDoesNotExist()
        }
    }

    @Test
    fun manyInTheBackgroundScrollBelowTheHeading() {
        val tasks = List(12) { watch.copy(id = "$it", name = "Watch $it") }
        show { BackgroundCard(Background(tasks = tasks), true, {}, {}, {}, { done += it }) { time } }
        compose.onNodeWithText("Watch 11").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("12 background tasks").assertIsDisplayed()
        compose.onNodeWithContentDescription("Stop Watch 11").performClick()
        assertEquals(listOf("11"), done)
    }

    @Test
    fun theOutputOfATaskFollowsItsEnd() {
        fun printed(lines: Int) = TaskOutput.Printed(List(lines) { "line $it" }.joinToString("\n", postfix = "\n"))
        var output by mutableStateOf<TaskOutput>(TaskOutput.Loading)
        show { TaskScreen(preview, output, { done += "back" }, { done += "stop" }) { time } }
        compose.onNodeWithContentDescription("Loading").assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy").assertDoesNotExist()

        output = printed(5_000)
        compose.onNodeWithText("line 4999").assertIsDisplayed()
        val drawn = compose.textsWith("line ").size
        assertTrue("$drawn lines are drawn", drawn < 100)
        output = printed(5_100)
        compose.onNodeWithText("line 5099").assertIsDisplayed()

        compose.onNodeWithText("line 5090").performTouchInput { swipeDown(endY = bottom + 400f) }
        compose.onNodeWithText("line 5099").assertDoesNotExist()
        val seen = compose.textsWith("line ")
        output = printed(5_200)
        assertEquals(seen, compose.textsWith("line "))

        output = printed(2)
        compose.onNodeWithText("$ pnpm dev --open").assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy").performClick()
        compose.onNodeWithText("Stop this task").performClick()
        compose.onNodeWithContentDescription("Back").performClick()
        assertEquals("line 0\nline 1\n", clipboard.text)
        assertEquals(listOf("stop", "back"), done)
    }

    @Test
    fun theScreenOfATaskSaysHowItStands() {
        var task by mutableStateOf(preview)
        var output by mutableStateOf<TaskOutput>(TaskOutput.Printed("ready"))
        var isStopping by mutableStateOf(false)
        show { TaskScreen(task, output, {}, { done += "stop" }, isStopping = isStopping) { time } }
        compose.onNodeWithText("Running · 4m 10s").assertIsDisplayed()
        advance(1_000)
        compose.onNodeWithText("Running · 4m 11s").assertIsDisplayed()
        compose.onNodeWithText("…").assertDoesNotExist()
        output = TaskOutput.Printed("ready", isCut = true)
        compose.onNodeWithText("…").assertIsDisplayed()

        isStopping = true
        compose.onNodeWithContentDescription("Stopping ${preview.name}").assertIsNotEnabled().performClick()
        assertEquals(emptyList<String>(), done)
        isStopping = false
        task = preview.copy(state = Step.State.Stopped, endedAt = preview.startedAt + 61_000)
        compose.onNodeWithText("Stopped · 1m 01s").assertIsDisplayed()
        compose.onNodeWithText("Stop this task").assertDoesNotExist()
        compose.onNodeWithText("ready").assertIsDisplayed()

        task = task.copy(state = Step.State.Done, endedAt = null)
        compose.onNodeWithText("Ended").assertIsDisplayed()
        output = TaskOutput.Printed("")
        compose.onNodeWithText("$ pnpm dev --open").assertIsDisplayed()
        output = TaskOutput.Gone
        compose.onNodeWithText("The output is no longer available").assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy").assertDoesNotExist()
    }

    @Test
    fun nothingIsCutInTheLargestText() {
        val long = "A helper with a name that is much longer than the screen"
        val helpers = SheetSamples.four + SheetSamples.speed.copy(id = "long", name = long)
        val task = preview.copy(name = "pnpm --filter desktop dev --host 0.0.0.0")
        var content by mutableStateOf<@Composable () -> Unit>({ HelperCard(helpers, {}) { time } })
        show { content() }
        assertEquals(listOf(long), compose.cutTexts())
        fontScale = 2f
        assertEquals(emptyList<String>(), compose.cutTexts())
        content = { BackgroundCard(Background(helpers, listOf(task)), true, {}, {}, {}, {}) { time } }
        assertEquals(emptyList<String>(), compose.cutTexts())
        content = { HelperScreen(helpers.last().copy(task = long), long, {}) {} }
        assertEquals(emptyList<String>(), compose.cutTexts())
        content = { TaskScreen(task, TaskOutput.Gone, {}, {}, Modifier.fillMaxSize()) { time } }
        assertEquals(emptyList<String>(), compose.cutTexts())
        compose.onNodeWithText("Stop this task").assertIsDisplayed()
    }
}
