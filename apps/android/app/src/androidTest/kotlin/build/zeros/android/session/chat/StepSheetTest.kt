package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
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
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTouchHeightIsEqualTo
import androidx.compose.ui.test.assertTouchWidthIsEqualTo
import androidx.compose.ui.test.click
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.session.above.HUGE_WORD
import build.zeros.android.session.above.assertHugeWordIsBroken
import build.zeros.android.useAppWindow
import build.zeros.core.markdown.Block
import build.zeros.core.turns.Activity
import build.zeros.core.turns.Answer
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChangedLine
import build.zeros.core.turns.Count
import build.zeros.core.turns.Details
import build.zeros.core.turns.Group
import build.zeros.core.turns.Step
import build.zeros.core.turns.Task
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.DetailsSheet
import build.zeros.session.chat.StepLook
import build.zeros.session.chat.StepSheet
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Locale

@RunWith(AndroidJUnit4::class)
class StepSheetTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val screens = StateRestorationTester(compose)
    private var steps by mutableStateOf(emptyList<Step>())
    private var isOpen by mutableStateOf(true)
    private var fontScale by mutableFloatStateOf(1f)
    private val clipboard = FakeClipboard()
    private var now = { SheetSamples.NOW }
    private var look = SheetSamples.look

    private fun show(vararg shown: Step) {
        steps = shown.toList()
        show {
            val group = Group("group", steps, listOf(Count(Activity.Edited, 1)))
            StepSheet(group.takeIf { isOpen }, { isOpen = false }, look, now)
        }
    }

    private fun show(sheet: @Composable () -> Unit) {
        compose.useAppWindow()
        screens.setContent {
            DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale)) {
                CompositionLocalProvider(LocalClipboard provides clipboard) { ZerosTheme(sheet) }
            }
        }
        compose.waitForIdle()
    }

    private fun tap(row: String) = compose.onNodeWithText(row).performClick()

    private fun numbered(count: Int) = List(count) { SheetSamples.step(Step.Kind.Read, "file $it") }

    private fun close() = compose.onNodeWithContentDescription("Close").performClick()

    /** The upper edge of the sheet. */
    private fun edge() = compose.onNodeWithContentDescription("Close").getUnclippedBoundsInRoot().top

    /** The list of the sheet. A box that is open has one of its own. */
    private fun scrollTo(index: Int) {
        compose.onAllNodes(hasScrollToIndexAction()).onFirst().performScrollToIndex(index)
        compose.waitForIdle()
    }

    private fun top(row: String) = compose.onNodeWithText(row).getUnclippedBoundsInRoot().top

    @Test
    fun aTapUnfoldsAStepInItsPlaceAndAnotherOneFoldsIt() {
        show(*SheetSamples.edited.toTypedArray())
        compose.onNodeWithText("Change").assertDoesNotExist()
        tap("Edited ActivityLead.swift")
        compose.onNodeWithText("Change").assertIsDisplayed()
        tap("Ran the iOS tests")
        compose.onNodeWithText("Command").assertIsDisplayed()
        compose.onNodeWithText("Change").assertExists()
        for (row in listOf("Edited ActivityLead.swift", "Ran the iOS tests")) {
            compose.onNodeWithText(row).assert(CAN_COLLAPSE)
        }
        tap("Edited ActivityLead.swift")
        compose.onNodeWithText("Change").assertDoesNotExist()
        compose.onNodeWithText("Command").assertIsDisplayed()
    }

    @Test
    fun aScreenReaderHearsWhetherAStepIsUnfoldedAndCanTurnIt() {
        show(SheetSamples.tests)
        val row = compose.onNodeWithText("Ran the iOS tests")
        row.assert(CAN_EXPAND).performSemanticsAction(SemanticsActions.Expand)
        compose.onNodeWithText("Command").assertIsDisplayed()
        row.assert(CAN_COLLAPSE).performSemanticsAction(SemanticsActions.Collapse)
        compose.onNodeWithText("Command").assertDoesNotExist()
        row.assert(CAN_EXPAND)
    }

    @Test
    fun aStepWithNothingToUnfoldIsNoButton() {
        show(SheetSamples.step(Step.Kind.Read, "README.md"))
        compose.onNodeWithText("Read README.md").assertHasNoClickAction().assert(!CAN_EXPAND)
    }

    @Test
    fun whatUnfoldsAtTheLowerEdgeComesIntoSight() {
        show(*SheetSamples.everyKind.toTypedArray())
        val last = compose.onNodeWithText("Edited PuzzleGlyph.swift").assertIsDisplayed()
        last.performClick()
        compose.onNodeWithText("let round = 1520.0", substring = true).assertIsDisplayed()
        last.assertIsDisplayed()
    }

    @Test
    fun whatUnfoldsAtTheLowerEdgeOfTheWholeSheetComesIntoSight() {
        show(*List(30) { SheetSamples.glyph.copy(id = "$it", subject = "$it.kt") }.toTypedArray())
        // The first tap pulls the sheet up.
        tap("Edited 0.kt")
        tap("Edited 0.kt")
        val end = compose.onRoot().getUnclippedBoundsInRoot().bottom
        val last =
            (0 until 30)
                .map { compose.onNodeWithText("Edited $it.kt") }
                .last { row -> row.isDisplayed() && row.getUnclippedBoundsInRoot().bottom <= end }
        assertTrue(last.getUnclippedBoundsInRoot().bottom > end - 60.dp)
        last.performClick()
        compose.onNodeWithText("let round = 1520.0", substring = true).assertIsDisplayed()
        last.assertIsDisplayed()
    }

    @Test
    fun copyTakesExactlyWhatTheBoxHolds() {
        val output = "\tone  \n\n✓ two\n\n"
        val boxes =
            listOf(
                Box.Command("cd a && pnpm  test"),
                Box.Input("{\n\t\"a\": 1\n}"),
                Box.Output(output),
                Box.Error("exit 1\n"),
                Box.Words("**All** of it", listOf(Block.Line)),
                SheetSamples.change(
                    "a.kt",
                    ChangedLine(1, "\tsame"),
                    ChangedLine(2, "old", ChangedLine.Kind.Removed),
                    ChangedLine(2, "new", ChangedLine.Kind.Added),
                    ChangedLine(null, "", ChangedLine.Kind.Gap),
                    ChangedLine(9, "end"),
                ),
                Box.Tasks(listOf(Task("Read", Task.State.Done), Task("Write", Task.State.Running))),
                Box.Answers(listOf(Answer("Which one?", "The first"), Answer("Why?", null))),
            )
        show(*boxes.mapIndexed { index, box -> SheetSamples.step(Step.Kind.Other, "Step $index", box) }.toTypedArray())
        val copied = mutableListOf<String?>()
        for (step in steps) {
            steps = listOf(step)
            tap(step.subject.orEmpty())
            compose.onNodeWithContentDescription("Copy, ", substring = true).performClick()
            compose.waitForIdle()
            copied += clipboard.text
        }
        val expected =
            listOf(
                "cd a && pnpm  test",
                "{\n\t\"a\": 1\n}",
                output,
                "exit 1\n",
                "**All** of it",
                " \tsame\n-old\n+new\n…\n end",
                "- [x] Read\n- [ ] Write",
                "Which one?\nThe first\n\nWhy?",
            )
        assertEquals(expected, copied)
    }

    @Test
    fun copySaysForAMomentThatItDidSo() {
        show(SheetSamples.running)
        tap("Running the iOS tests")
        compose.onNodeWithContentDescription("Copy, Output").assertExists()
        val copy = compose.onNodeWithContentDescription("Copy, Command")
        copy.assertTouchHeightIsEqualTo(48.dp).assertTouchWidthIsEqualTo(48.dp)
        compose.waitForIdle()
        compose.mainClock.autoAdvance = false
        copy.performClick()
        compose.mainClock.advanceTimeBy(500)
        compose.onNodeWithContentDescription("Copied").assertExists()
        compose.mainClock.advanceTimeBy(1_500)
        compose.onNodeWithContentDescription("Copied").assertDoesNotExist()
        copy.assertExists()
    }

    @Test
    fun aPictureHasNothingToCopy() {
        val picture = Attachment("home.png", "image/png", Attachment.Kind.Image)
        show(SheetSamples.step(Step.Kind.Picture, null, Box.Picture(picture), id = "p"))
        tap("Looked at a picture")
        compose.onNodeWithText("home.png").assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy", substring = true).assertDoesNotExist()
    }

    @Test
    fun aFailedStepSaysSoAndUnfoldsItsError() {
        show(SheetSamples.failed)
        compose.onNode(hasText("Ran the lint check") and hasContentDescription("Failed")).performClick()
        compose.onNodeWithText("Error").assertIsDisplayed()
        compose.onNodeWithText("exit 1 after 9s").assertIsDisplayed()
        compose.onNodeWithContentDescription("Copy, Error").assertIsDisplayed()
    }

    @Test
    fun theListFollowsNewStepsOnlyFromItsEnd() {
        // One of them still runs, so the sheet makes room for the others.
        fun numbered(count: Int) = List(count) { SheetSamples.step(Step.Kind.Read, "file $it") } + SheetSamples.running
        show(*numbered(3).toTypedArray())
        for (count in 4..30) steps = numbered(count).also { compose.waitForIdle() }
        compose.onNodeWithText("Read file 29").assertIsDisplayed()

        compose.onNodeWithText("Read file 25").performTouchInput { swipeDown(endY = bottom + 400f) }
        compose.onNodeWithText("Read file 29").assertDoesNotExist()
        val seen = compose.textsWith("Read file").associateWith(::top)
        assertTrue(seen.isNotEmpty())
        steps = numbered(40)
        compose.waitForIdle()
        assertEquals(seen, compose.textsWith("Read file").associateWith(::top))
        compose.onNodeWithText("Read file 39").assertDoesNotExist()
    }

    @Test
    fun theSheetOfAWorkingAgentGrowsOnceAndNotAfterThePersonPulledItDown() {
        show(*numbered(20).toTypedArray(), SheetSamples.running)
        val whole = edge()
        compose.onNodeWithContentDescription("Show less").performSemanticsAction(SemanticsActions.Collapse)
        compose.waitForIdle()
        val half = edge()
        assertTrue("$whole $half", half > whole)
        // The step ends, and the next one begins.
        steps = numbered(21)
        compose.waitForIdle()
        steps = numbered(21) + SheetSamples.running
        compose.waitForIdle()
        assertEquals(half, edge())
        screens.emulateSavedInstanceStateRestore()
        compose.waitForIdle()
        assertEquals(half, edge())

        close()
        compose.waitForIdle()
        isOpen = true
        compose.waitForIdle()
        assertEquals(whole, edge())
    }

    @Test
    fun aSheetThatIsTouchedWhileItClosesStillGoes() {
        var taps = 0
        steps = numbered(3)
        show {
            Text("Behind", Modifier.padding(top = 60.dp).clickable { taps++ })
            val group = Group("group", steps, listOf(Count(Activity.Explored, 3)))
            StepSheet(group.takeIf { isOpen }, { isOpen = false }, look, now)
        }
        compose.mainClock.autoAdvance = false
        close()
        compose.mainClock.advanceTimeBy(80)
        compose.onRoot().performTouchInput {
            down(Offset(centerX, bottom - 100f))
            repeat(5) { moveBy(Offset(0f, 12f), 16) }
            up()
        }
        compose.mainClock.autoAdvance = true
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Close").assertDoesNotExist()
        compose.onNodeWithText("Behind").performTouchInput { click() }
        assertEquals(1, taps)
    }

    @Test
    fun aChangeThatIsCutSaysThatItGoesOn() {
        val added = List(4) { ChangedLine(it + 1, "line $it", ChangedLine.Kind.Added) }
        val gap = ChangedLine(null, "", ChangedLine.Kind.Gap)
        show(
            SheetSamples.step(Step.Kind.Write, "whole", Box.Change("whole", added), id = "whole"),
            SheetSamples.step(Step.Kind.Write, "cut", Box.Change("cut", added + gap), id = "cut"),
        )
        tap("Wrote whole")
        compose.onNodeWithText("line 3", substring = true).assertExists()
        compose.onNodeWithText("…").assertDoesNotExist()
        tap("Wrote cut")
        compose.onNodeWithText("…").assertExists()
    }

    @Test
    fun aStepThatEndsKeepsItsRowOpen() {
        show(SheetSamples.running)
        tap("Running the iOS tests")
        steps = listOf(SheetSamples.running.copy(state = Step.State.Done, endedAt = now()))
        compose.onNodeWithText("Ran the iOS tests").assert(CAN_COLLAPSE)
        compose.onNodeWithText("Output").assertIsDisplayed()
    }

    @Test
    fun theLastLineOfARunningCommandIsGrey() {
        fun color(line: String): Color {
            val layouts = mutableListOf<TextLayoutResult>()
            compose
                .onNodeWithText(line, substring = true)
                .performSemanticsAction(SemanticsActions.GetTextLayoutResult) { check(it(layouts)) }
            val layout = layouts.single()
            return layout.layoutInput.style.color
        }

        fun colors() = listOf("HomeFramesTests", "running testCompactView…").map(::color)
        show(SheetSamples.running)
        tap("Running the iOS tests")
        assertEquals(listOf(ZerosColors.fg1, ZerosColors.fg3), colors())
        steps = listOf(SheetSamples.running.copy(state = Step.State.Done, endedAt = now()))
        assertEquals(listOf(ZerosColors.fg1, ZerosColors.fg1), colors())
    }

    @Test
    fun aVeryLongOutputShowsItsEndAndDrawsOnlyWhatIsSeen() {
        fun output(lines: Int) =
            SheetSamples.running.copy(boxes = listOf(Box.Output(List(lines) { "line $it" }.joinToString("\n"))))
        show(output(5_000))
        tap("Running the iOS tests")
        compose.onNodeWithText("line 4999").assertIsDisplayed()
        compose.onNodeWithText("line 0").assertDoesNotExist()
        val drawn = compose.textsWith("line ").size
        assertTrue("$drawn lines are drawn", drawn < 60)

        steps = listOf(output(5_010))
        compose.onNodeWithText("line 5009").assertIsDisplayed()

        compose.onNodeWithText("line 5000").performTouchInput { swipeDown(endY = bottom + 300f) }
        compose.onNodeWithText("line 5009").assertDoesNotExist()
        val seen = compose.textsWith("line ")
        steps = listOf(output(5_020))
        assertEquals(seen, compose.textsWith("line "))
    }

    @Test
    fun strangeOutputIsDrawn() {
        val texts = listOf("", "\n\n\n", "x".repeat(200_000), "\u0000\uD83D", "\uD83D\uDE00".repeat(2_000))
        val strange =
            texts.mapIndexed { index, text ->
                val change = SheetSamples.change("", ChangedLine(null, text, ChangedLine.Kind.Added))
                val boxes =
                    arrayOf(Box.Output(text), Box.Command(text), Box.Input(text), change, Box.Words(text, listOf()))
                SheetSamples.step(Step.Kind.Other, "Step $index", *boxes)
            }
        show(*strange.toTypedArray())
        val empty = listOf(SheetSamples.change("a"), Box.Tasks(listOf()), Box.Answers(listOf()))
        for (step in strange + SheetSamples.step(Step.Kind.Other, "Empty", *empty.toTypedArray())) {
            steps = listOf(step)
            tap(step.subject.orEmpty())
            for (index in step.boxes.size downTo 0) scrollTo(index)
            compose.onNodeWithText(step.subject.orEmpty()).assertIsDisplayed()
        }
    }

    @Test
    fun stepsWithTheSameIdAreAllThere() {
        val twice = SheetSamples.step(Step.Kind.Read, "a.kt", id = "same")
        show(twice, twice.copy(subject = "b.kt"), twice.copy(subject = "c.kt"))
        for (name in listOf("a.kt", "b.kt", "c.kt")) compose.onNodeWithText("Read $name").assertIsDisplayed()
    }

    @Test
    fun theLinesOfAChangeMoveSidewaysTogether() {
        val lines =
            listOf(ChangedLine(1, "short"), ChangedLine(2, "long ".repeat(40), ChangedLine.Kind.Added))
        show(SheetSamples.step(Step.Kind.Edit, "a.kt", SheetSamples.change("a.kt", *lines.toTypedArray()), id = "a"))
        tap("Edited a.kt")
        val short = compose.onNodeWithText("short", substring = true)
        val long = compose.onNodeWithText("long", substring = true)

        fun left(isLong: Boolean) = (if (isLong) long else short).fetchSemanticsNode().positionInRoot.x
        val before = left(isLong = false)
        assertEquals(before, left(isLong = true))
        long.performTouchInput { swipeLeft(startX = 300f, endX = 100f) }
        assertTrue(left(isLong = false) < before - 100)
        assertEquals(left(isLong = false), left(isLong = true))
    }

    @Test
    fun aScreenReaderHearsTheStateOfATaskAndAMissingAnswer() {
        val tasks = Task.State.entries.map { Task("Task $it", it) }
        val answers = listOf(Answer("Which one?", "The first"), Answer("Why?", null))
        show(SheetSamples.step(Step.Kind.Tasks, null, Box.Tasks(tasks), Box.Answers(answers), id = "tasks"))
        tap("Updated the task list")
        compose.onNode(hasText("Task Open") and hasStateDescription("Not done")).assertIsDisplayed()
        compose.onNode(hasText("Task Running") and hasStateDescription("In progress")).assertIsDisplayed()
        compose.onNode(hasText("Task Done") and hasStateDescription("Done")).assertIsDisplayed()
        compose.onNode(hasText("Which one?") and hasText("The first")).assertExists()
        compose.onNode(hasText("Why?") and hasText("No answer")).assertExists()
    }

    @Test
    fun aVeryLongWordIsBroken() {
        val tasks = Box.Tasks(listOf(Task(HUGE_WORD, Task.State.Done)))
        val answers = Box.Answers(listOf(Answer(HUGE_WORD, HUGE_WORD)))
        show(SheetSamples.step(Step.Kind.Tasks, null, tasks, answers, Box.Output(HUGE_WORD), id = "tasks"))
        tap("Updated the task list")
        compose.onNodeWithText("Output").assertExists()
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun everyKindHasItsWordsInEveryState() {
        show()
        for ((kind, words) in WORDS) {
            val (of, alone, ofNow, aloneNow) = words
            for (state in Step.State.entries) {
                val isRunning = state == Step.State.Running
                val step = Step("step", kind, state = state, startedAt = now())
                for ((subject, expected) in listOf(
                    (if (kind == Step.Kind.Wait) "30" else "it") to (if (isRunning) ofNow else of),
                    null to (if (isRunning) aloneNow else alone),
                )) {
                    steps = listOf(step.copy(subject = subject))
                    compose.onNodeWithText(expected).assertIsDisplayed()
                }
                steps = listOf(step.copy(subject = "it", title = "Made a page in Notion"))
                compose.onNodeWithText("Made a page in Notion").assertIsDisplayed()
            }
        }
        assertEquals(Step.Kind.entries.toSet(), WORDS.keys)
    }

    @Test
    fun whatCameOutStandsAtTheRight() {
        val results =
            mapOf(
                SheetSamples.lines(24, 0) to "+24",
                SheetSamples.lines(0, 3) to "−3",
                SheetSamples.lines(2, 1) to "+2 −1",
                Step.Result.Progress(3, 5) to "3 of 5",
                Step.Result.Number("#412") to "#412",
                SheetSamples.reply(Step.Result.How.Answered) to "Answered",
                SheetSamples.reply(Step.Result.How.Skipped) to "Skipped",
                SheetSamples.reply(Step.Result.How.Allowed) to "Allowed",
                SheetSamples.reply(Step.Result.How.Denied) to "Denied",
            )
        show()
        for ((result, words) in results) {
            steps = listOf(SheetSamples.step(Step.Kind.Edit, "a.kt", result = result))
            compose.onNodeWithText("Edited a.kt").assert(hasText(words))
        }
        steps = listOf(SheetSamples.step(Step.Kind.Edit, "a.kt", result = SheetSamples.lines(2, 1)))
        compose.onNodeWithContentDescription("2 lines added, 1 line removed").assertIsDisplayed()
        steps = listOf(SheetSamples.step(Step.Kind.Edit, "a.kt", result = SheetSamples.lines(0, 0)))
        compose.onNodeWithText("Edited a.kt").assert(!hasText("0", substring = true))
        steps = listOf(SheetSamples.step(Step.Kind.Command, "a", state = Step.State.Stopped))
        compose.onNodeWithText("Ran a").assert(hasText("Stopped"))
    }

    @Test
    fun theTimeOfARunningStepCountsAndNothingElseIsDrawnAgain() {
        var draws = 0
        look = StepLook({ _, _ -> Text("Words", Modifier.fillMaxWidth()).also { draws++ } }, { _, _ -> })
        val start = compose.mainClock.currentTime
        now = { SheetSamples.NOW + 400 + compose.mainClock.currentTime - start }
        show(SheetSamples.thought, SheetSamples.running)
        tap("Thought about the easing")
        compose.waitForIdle()
        val before = draws
        assertTrue(before > 0)

        /** Nothing but the clock moves until so many milliseconds after the sheet was opened. */
        fun waitUntil(time: Long) {
            val rest = SheetSamples.NOW + time - now()
            assertTrue("$rest", rest > 0)
            compose.mainClock.advanceTimeBy(rest)
        }
        // It changes on the full second, and not a second after the sheet was opened.
        waitUntil(5_950)
        compose.onNodeWithText("2m 19s", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithContentDescription("2 minutes, 19 seconds").assertIsDisplayed()
        waitUntil(6_050)
        compose.onNodeWithText("2m 20s", useUnmergedTree = true).assertExists()
        for (second in 7..11) waitUntil(second * 1_000L)
        compose.onNodeWithText("2m 25s", useUnmergedTree = true).assertExists()
        assertEquals(before, draws)

        steps = listOf(SheetSamples.running.copy(state = Step.State.Done, endedAt = now()))
        compose.onNodeWithText("2m", substring = true, useUnmergedTree = true).assertDoesNotExist()
    }

    @Test
    fun aLongNameStaysOnOneLineAndIsWholeInTheLargestText() {
        val name = "ATestWithAVeryLongName".repeat(4) + ".kt"
        val rows =
            listOf(
                SheetSamples.step(Step.Kind.Edit, name, id = "long", result = SheetSamples.lines(200, 100)),
                SheetSamples.failed,
                SheetSamples.step(Step.Kind.Tasks, null, Box.Tasks(listOf(Task(name, Task.State.Done))), id = "tasks"),
                SheetSamples.glyph,
                SheetSamples.tests,
            )
        show(*rows.toTypedArray())
        assertEquals(listOf("Edited $name"), compose.cutTexts())
        tap("Updated the task list")
        tap("Ran the lint check")
        fontScale = 2f
        compose.waitForIdle()
        // The rows and their three open boxes.
        for (index in 0 until rows.size + 3) {
            scrollTo(index)
            assertEquals(emptyList<String>(), compose.cutTexts())
        }
        compose.onAllNodesWithText("Edited $name").assertCountEquals(0)
        scrollTo(0)
        compose.onNodeWithText("Edited $name").assertHeightIsAtLeast(120.dp).assert(hasText("+200 −100"))
    }

    @Test
    fun theDetailsLeaveOutWhatNobodySaid() {
        val now = LocalDateTime.of(2027, 1, 1, 9, 41).atZone(ZoneId.systemDefault())
        val none = Details(0, 0, null, null, null, null, null, null)
        var details by mutableStateOf(none)
        Locale.setDefault(Locale.US)
        show { DetailsSheet(details, {}) { now.toInstant().toEpochMilli() } }

        fun assertRows(vararg rows: Pair<String, String>) {
            for ((name, value) in rows) compose.onNode(hasText(name) and hasText(value)).assertIsDisplayed()
            // And nothing else but the title.
            compose.onNodeWithText("Details").assertIsDisplayed()
            compose.onAllNodes(hasText("", substring = true)).assertCountEquals(rows.size + 1)
        }
        assertRows()
        details = none.copy(finishedAt = now.minusHours(9).toInstant().toEpochMilli(), read = 1)
        assertRows("Finished" to "Today, 12:41 AM", "Read" to "1 token")
        details = none.copy(finishedAt = now.minusHours(10).toInstant().toEpochMilli(), written = 0)
        assertRows("Finished" to "Yesterday, 11:41 PM", "Written" to "0 tokens")
        details = none.copy(finishedAt = now.minusDays(2).toInstant().toEpochMilli(), effort = "high")
        assertRows("Finished" to "Dec 30, 2026, 9:41 AM", "Effort" to "High")
        details = none.copy(workedFor = 3_900_000, readFromMemory = 312_400, cost = 1.5, isCostEstimated = true)
        assertRows("Worked for" to "1h 05m", "Read from memory" to "312,400 tokens", "Cost" to "about $1.50")
        details = none.copy(cost = .0012)
        assertRows("Cost" to "$0.0012")
        details = none.copy(read = -5, written = Long.MAX_VALUE, cost = Double.NaN, model = " ")
        assertRows("Written" to "9,223,372,036,854,775,807 tokens")
    }

    private companion object {
        val CAN_EXPAND = SemanticsMatcher.keyIsDefined(SemanticsActions.Expand)
        val CAN_COLLAPSE = SemanticsMatcher.keyIsDefined(SemanticsActions.Collapse)

        /** With what it is about and without, when it is over; and both while it runs. */
        val WORDS =
            mapOf(
                Step.Kind.Thought to listOf("Thought about it", "Thought", "Thinking about it", "Thinking"),
                Step.Kind.Read to listOf("Read it", "Read a file", "Reading it", "Reading a file"),
                Step.Kind.Picture to
                    listOf(
                        "Looked at a picture",
                        "Looked at a picture",
                        "Looking at a picture",
                        "Looking at a picture",
                    ),
                Step.Kind.Search to
                    listOf("Searched “it”", "Searched the files", "Searching “it”", "Searching the files"),
                Step.Kind.List to listOf("Listed it", "Listed files", "Listing it", "Listing files"),
                Step.Kind.Edit to listOf("Edited it", "Edited a file", "Editing it", "Editing a file"),
                Step.Kind.Write to listOf("Wrote it", "Wrote a file", "Writing it", "Writing a file"),
                Step.Kind.Delete to listOf("Deleted it", "Deleted a file", "Deleting it", "Deleting a file"),
                Step.Kind.Move to listOf("Moved it", "Moved a file", "Moving it", "Moving a file"),
                Step.Kind.Command to listOf("Ran it", "Ran a command", "Running it", "Running a command"),
                Step.Kind.WebSearch to
                    listOf(
                        "Searched the web for it",
                        "Searched the web",
                        "Searching the web for it",
                        "Searching the web",
                    ),
                Step.Kind.WebPage to listOf("Read it", "Read a web page", "Reading it", "Reading a web page"),
                Step.Kind.Tool to listOf("Used it", "Used a tool", "Using it", "Using a tool"),
                Step.Kind.Skill to
                    listOf("Used the skill it", "Used a skill", "Using the skill it", "Using a skill"),
                Step.Kind.Tasks to
                    listOf(
                        "Updated the task list",
                        "Updated the task list",
                        "Updating the task list",
                        "Updating the task list",
                    ),
                Step.Kind.Question to listOf("Asked it", "Asked a question", "Asking it", "Asking a question"),
                Step.Kind.Approval to
                    listOf("Asked to run it", "Asked for permission", "Asking to run it", "Asking for permission"),
                Step.Kind.MadeRoom to
                    listOf(
                        "Made room in the chat",
                        "Made room in the chat",
                        "Making room in the chat",
                        "Making room in the chat",
                    ),
                Step.Kind.PullRequest to
                    listOf(
                        "Opened a pull request",
                        "Opened a pull request",
                        "Opening a pull request",
                        "Opening a pull request",
                    ),
                Step.Kind.Wait to listOf("Waited 30 seconds", "Waited", "Waiting 30 seconds", "Waiting"),
                Step.Kind.Said to listOf("it", "Wrote a message", "it", "Writing a message"),
                Step.Kind.Other to listOf("it", "Used a tool", "it", "Using a tool"),
            )
    }
}
