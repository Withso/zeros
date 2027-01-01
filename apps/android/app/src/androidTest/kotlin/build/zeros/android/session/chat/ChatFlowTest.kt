package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleContent
import build.zeros.android.cloud.SampleMessage
import build.zeros.android.cloud.SampleMessages
import build.zeros.android.cloud.SampleMessages.by
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.SampleTask
import build.zeros.android.pressBack
import build.zeros.core.live.LiveState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith

/** A session as a person reads it, with the real core and a server in memory. */
@RunWith(AndroidJUnit4::class)
class ChatFlowTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val workspace = app.cloud.running
    private val chat = workspace.chats.first()

    /** Opens the session, in which these [messages] came last. */
    private fun open(vararg messages: SampleMessage) {
        if (messages.isNotEmpty()) app.cloud.say(chat, *messages)
        app.start()
        waitFor(workspace.name)
        compose.onNodeWithText(workspace.name).performClick()
        if (messages.isEmpty()) waitFor(LAST)
    }

    private fun waitFor(text: String) {
        app.waitUntil { compose.onAllNodes(hasText(text, substring = true)).fetchSemanticsNodes().isNotEmpty() }
    }

    private fun waitUntilGone(text: String) {
        app.waitUntil { compose.onAllNodesWithText(text).fetchSemanticsNodes().isEmpty() }
    }

    private fun text(part: String) = compose.onNodeWithText(part, substring = true)

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(
            compose
                .onAllNodes(isRoot())
                .onFirst()
                .captureToImage()
                .asAndroidBitmap(),
            "session-$name",
        )
    }

    @Test
    fun joinedSleepingTaskSurvivesAColdStart() {
        open(SampleMessages.runningTask())
        app.cloud.background(chat, listOf(SampleTask("preview", "pnpm dev", "ready")))
        waitFor("1 task")
        compose.onNodeWithText("1 task").performClick()
        waitFor("pnpm dev")
        app.cloud.sleep(workspace)
        waitFor("The workspace is asleep")
        app.resetPhone()
        waitFor(workspace.name)
        compose.onNodeWithText(workspace.name).performClick()
        waitFor(LAST)
        compose.mainClock.advanceTimeBy(5_000)
        waitFor("1 task")
        compose.onNodeWithText("1 task").performClick()
        text("The workspace is asleep").assertIsDisplayed()
        compose.onNodeWithText("Start").performClick()
        app.waitUntil { app.cloud.requests.any { it.path.endsWith("/start") } }
        assertEquals(1, app.cloud.requests.count { it.path.endsWith("/start") })
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun joinedWideChangeCountsTheWholeStep() {
        val lines = Array(2001) { "+line $it" }
        lines[lines.lastIndex] = "+" + "x".repeat(2300) + "end"
        open(
            SampleMessages.person("Write the lines"),
            SampleMessages.editing("Long.kt", 1, *lines),
            SampleMessages.agent("Done"),
        )
        waitFor("Edited 1 file")
        text("Edited 1 file").performClick()
        waitFor("Edited Long.kt")
        text("Edited Long.kt").performClick()
        waitFor("Change")
        compose.onNodeWithContentDescription("Open wide").performClick()
        waitFor("Long.kt")
        text("+2001").assertIsDisplayed()
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(2000)
        text("xxxend").assertExists()
    }

    @Test
    fun joinedWidePartialStepNamesTheReportedCountsAndTheCut() {
        open(SampleMessages.person("Update the file"), SampleMessages.partialEdit(), SampleMessages.agent("Done"))
        waitFor("Edited 1 file")
        text("Edited 1 file").performClick()
        waitFor("Edited Partial.kt")
        text("Edited Partial.kt").performClick()
        waitFor("Change")
        compose.onNodeWithContentDescription("Open wide").performClick()
        waitFor("Partial.kt")
        text("+55 −2").assertIsDisplayed()
        text("Too large to show the rest").assertIsDisplayed()
    }

    @Test
    fun sessionExtrasOpensTheRecordedChangeAndComesBackToItsStep() {
        open()
        text("Edited 5 files").performClick()
        waitFor("ActivityLead.swift")
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Edited ActivityLead.swift"))
        waitFor("Edited ActivityLead.swift")
        text("Edited ActivityLead.swift").performClick()
        waitFor("Change")
        save("033")
        compose.onNodeWithContentDescription("Open wide").performClick()
        waitFor("ActivityLead.swift")
        text("style: on ? .stream : .agent,").assertIsDisplayed()
        text("1 of 2 · +6 −2").assertIsDisplayed()
        text("38 lines without a change").assertIsDisplayed()
        text("a.seed == b.seed && a.on == b.on").assertIsDisplayed()
        save("110")
        compose.onNodeWithContentDescription("The next file").assertIsDisplayed().performClick()
        text("PuzzleGlyph.swift").assertIsDisplayed()
        compose.onNodeWithContentDescription("The file before").performClick()
        text("ActivityLead.swift").assertIsDisplayed()
        compose.pressBack()
        waitFor("Edited ActivityLead.swift")
        text("style: on ? .stream : .agent,").assertIsDisplayed()
    }

    @Test
    fun sessionExtrasStartFromBackgroundWorkSendsNothing() {
        open()
        app.cloud.background(chat, listOf(SampleTask("preview", "pnpm dev", "ready")))
        waitFor("1 task")
        compose.onNodeWithText("1 task").performClick()
        waitFor("pnpm dev")
        app.cloud.sleep(workspace)
        waitFor("Asleep")
        compose.waitForIdle()
        text("The workspace is asleep").assertIsDisplayed()
        save("151-tasks")
        compose.onNodeWithText("Start").performClick()
        app.waitUntil { app.cloud.requests.any { it.path.endsWith("/start") } }
        app.cloud.wake(workspace)
        waitUntilGone("The workspace is asleep")
        assertEquals(1, app.cloud.requests.count { it.path.endsWith("/start") })
        assertEquals(0, app.cloud.prompts.sent.size)
    }

    @Test
    fun sessionExtrasAWorkspaceCanSleepWhileReadingTaskOutput() {
        open()
        app.cloud.background(chat, listOf(SampleTask("preview", "pnpm dev", "ready in 612 ms")))
        waitFor("1 task")
        compose.onNodeWithText("1 task").performClick()
        waitFor("pnpm dev")
        text("pnpm dev").performClick()
        waitFor("ready in 612 ms")
        app.cloud.sleep(workspace)
        waitFor("The workspace is asleep")
        text("Stop this task").assertDoesNotExist()
        text("ready in 612 ms").assertIsDisplayed()
        save("151-output")
        compose.mainClock.advanceTimeBy(5_000)
        app.cloud.background(chat, emptyList())
        compose.onNodeWithText("Start").performClick()
        app.waitUntil { app.cloud.requests.any { it.path.endsWith("/start") } }
        assertEquals(1, app.cloud.requests.count { it.path.endsWith("/start") })
        assertEquals(0, app.cloud.prompts.sent.size)
        app.cloud.wake(workspace)
        compose.mainClock.advanceTimeBy(5_000)
        text("ready in 612 ms").assertIsDisplayed()
    }

    @Test
    fun aGroupOpensItsStepsAndAStepWhatItDid() {
        open()
        save("001-flow")
        text("Edited 5 files").performClick()
        waitFor("ActivityLead.swift")
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Edited ActivityLead.swift"))
        waitFor("Edited ActivityLead.swift")
        save("032-flow")
        text("Edited ActivityLead.swift").performClick()
        waitFor("Change")
        text("style: on ? .stream : .agent,").assertIsDisplayed()
        save("033-flow")
        // Google's sheet goes down to the half first.
        compose.pressBack()
        compose.waitForIdle()
        text("Edited ActivityLead.swift").assertIsDisplayed()
        compose.pressBack()
        waitUntilGone("Edited ActivityLead.swift")
        text(LAST).assertIsDisplayed()
    }

    @Test
    fun aNewAnswerIsReadWhileItIsWritten() {
        open()
        app.cloud.say(chat, SampleMessages.person("now make it faster"))
        app.cloud.status(chat, LiveState.Working)
        waitFor("now make it faster")
        app.cloud.say(chat, SampleMessages.reading("/workspace/App/PuzzleGlyph.swift"))
        compose.mainClock.advanceTimeBy(2_000)
        save("029-flow")
        app.cloud.say(chat, SampleMessages.agent("The loader is", id = "answer"))
        waitFor("The loader is")
        app.cloud.say(chat, SampleMessages.agent("The loader is faster now.", id = "answer"))
        waitFor("The loader is faster now.")
        text("The loader is faster now.").assertIsDisplayed()
        save("031-flow")
        app.cloud.status(chat, LiveState.Idle)
        waitFor("Explored 1 file")
        save("001-flow-later")
    }

    @Test
    fun aHelperOpensOnItsOwnPageAndItsStepsOnTop() {
        open()
        val helper = SampleMessages.helping("Check the rows", "Compare the rows. Change nothing.")
        app.cloud.status(chat, LiveState.Working)
        app.cloud.say(chat, SampleMessages.person("compare both"), helper)
        waitFor("Check the rows")
        val file = "/workspace/App/HomeRow.kt"
        app.cloud.say(chat, SampleMessages.reading(file, id = "read", isDone = false).by(helper))
        waitFor("Reading HomeRow.kt")
        save("037-flow")
        text("Check the rows").performClick()
        waitFor("Compare the rows. Change nothing.")
        save("038-flow")

        val report = "Both are 48 high."
        app.cloud.say(chat, SampleMessages.reading(file, id = "read").by(helper))
        app.cloud.say(chat, SampleMessages.agent(report).by(helper))
        waitFor(report)
        text("Explored 1 file").performClick()
        waitFor("Read HomeRow.kt")
        compose.pressBack()
        waitUntilGone("Read HomeRow.kt")
        text(report).assertIsDisplayed()

        app.cloud.say(chat, SampleMessages.helping("Check the rows", "Compare the rows.", report, helper.id))
        app.cloud.status(chat, LiveState.Idle)
        compose.pressBack()
        waitUntilGone("Compare the rows.")
        text("Check the rows").assertIsDisplayed()
    }

    @Test
    fun aTaskInTheBackgroundTellsWhatItPrintsUntilItIsStopped() {
        open()
        app.cloud.background(chat, listOf(SampleTask("preview", "pnpm dev", "ready in 612 ms\n")))
        waitFor("1 task")
        compose.onNodeWithText("1 task").performClick()
        waitFor("pnpm dev")
        save("041-flow")
        text("pnpm dev").performClick()
        waitFor("ready in 612 ms")
        save("042-flow")
        app.cloud.background(chat, listOf(SampleTask("preview", "pnpm dev", "ready in 612 ms\nGET / 200\n")))
        waitFor("GET / 200")
        text("Stop this task").performClick()
        app.waitUntil { chat.tasks.isEmpty() }
        waitUntilGone("Stop this task")
        text("GET / 200").assertIsDisplayed()
        compose.pressBack()
        waitFor(LAST)
        waitUntilGone("pnpm dev")
    }

    @Test
    fun aFileInAnAnswerIsReadFromTheWorkspace() {
        open(SampleMessages.agent("See [the rules](${SampleContent.RULES})."))
        waitFor("See the rules.")
        val (left, width) = text("See the rules.").placeOf("the rules")
        text("See the rules.").performTouchInput { click(Offset(left + width / 2, centerY)) }
        waitFor("A row is 44 high")
        save("022-flow")
        compose.pressBack()
        waitUntilGone("menu-rules.md")
        text("See the rules.").assertIsDisplayed()
    }

    @Test
    fun aFileStaysWhenTheWorkspaceFallsAsleepWhileThePersonIsAway() {
        open(SampleMessages.agent("See [the rules](${SampleContent.RULES})."))
        waitFor("See the rules.")
        val (left, width) = text("See the rules.").placeOf("the rules")
        text("See the rules.").performTouchInput { click(Offset(left + width / 2, centerY)) }
        waitFor("A row is 44 high")
        val activity = compose.activityRule.scenario
        activity.moveToState(Lifecycle.State.CREATED)
        // The connection ends only a while after the person left.
        app.waitUntil {
            compose.mainClock.advanceTimeBy(10_000)
            !app.cloud.isConnected(workspace)
        }
        app.cloud.sleep(workspace)
        activity.moveToState(Lifecycle.State.RESUMED)
        compose.mainClock.advanceTimeBy(10_000)
        text("A row is 44 high").assertIsDisplayed()
    }

    @Test
    fun aPushKeepsThePlace() {
        workspace.repositories = mapOf(workspace.repository to "a1", "withso/other" to "b1")
        open(*SampleScenes.history(turns = 40))
        waitFor("answer 39")
        app.waitUntil { app.cloud.isConnected(workspace) }
        val list = compose.onNode(hasScrollToIndexAction())
        list.performScrollToIndex(20)
        val seen = compose.onAllNodes(hasText("answer", substring = true)).fetchSemanticsNodes().map { it.boundsInRoot }
        workspace.repositories = mapOf(workspace.repository to "a2", "withso/other" to "b1")
        app.cloud.wake(workspace)
        compose.mainClock.advanceTimeBy(5_000)
        compose.waitForIdle()
        text("answer 39").assertDoesNotExist()
        assertEquals(
            seen,
            compose.onAllNodes(hasText("answer", substring = true)).fetchSemanticsNodes().map { it.boundsInRoot },
        )
    }

    @Test
    fun aStepThatFailedSaysWhy() {
        open(failedLint())
        val summary = "Edited 5 files (1 failed)"
        waitFor(summary)
        compose.onNode(hasText(summary) and hasText("+149 −105")).assertIsDisplayed().performClick()
        waitFor("ActivityLead.swift")
        compose.onNodeWithContentDescription("Show more").performSemanticsAction(SemanticsActions.Expand)
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Ran the lint check"))
        checkFailedLint(summary)
        save("035-flow")
    }

    @Test
    fun aStepThatFailedWithoutFileChangesKeepsTheCommandCount() {
        open(SampleMessages.person("Check the code"), failedLint())
        val summary = "Ran 1 command (1 failed)"
        waitFor(summary)
        text(summary).assertIsDisplayed().performClick()
        checkFailedLint(summary)
        save("failed-command")
    }

    private fun failedLint() = SampleMessages.failing("pnpm lint", "Run the lint check", "waiting was never used")

    private fun checkFailedLint(summary: String) {
        waitFor("Ran the lint check")
        compose.onNode(hasText(summary) and isHeading()).assertIsDisplayed()
        val step = hasText("Ran the lint check") and hasContentDescription("Failed")
        compose.onNode(step).assertIsDisplayed().performClick()
        waitFor("waiting was never used")
        text("pnpm lint").assertIsDisplayed()
        text("Error").assertIsDisplayed()
        text("waiting was never used").assertIsDisplayed()
        text("exit 1").assertIsDisplayed()
    }

    @Test
    fun earlierMessagesComeWhenThePersonScrollsUp() {
        open(*SampleScenes.history(turns = 400))
        waitFor("answer 399")
        val list = compose.onNode(hasScrollToIndexAction())
        // Twice, because what is above comes only then.
        repeat(2) {
            list.performScrollToIndex(0)
            compose.waitForIdle()
        }
        app.waitUntil {
            list.performScrollToIndex(0)
            compose.onAllNodesWithText("Started", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        text("how does the run stream loader work").assertIsDisplayed()
    }

    @Test
    fun whatCantBeLoadedIsSaidAndTriedAgain() {
        open(*SampleScenes.history(turns = 400))
        waitFor("answer 399")
        app.cloud.isOnline = false
        val list = compose.onNode(hasScrollToIndexAction())
        app.waitUntil {
            list.performScrollToIndex(0)
            compose.onAllNodesWithText("Couldn’t load more").fetchSemanticsNodes().isNotEmpty()
        }
        save("010-flow")
        app.cloud.isOnline = true
        text("Try again").performClick()
        waitUntilGone("Couldn’t load more")
    }

    @Test
    fun theMenuOfAnAnswerCopiesIt() {
        open()
        text(LAST).performTouchInput { longClick() }
        waitFor("Select text")
        save("024-flow")
        compose.pressBack()
        waitUntilGone("Select text")
        text(LAST).assertIsDisplayed()
    }

    /** From where [words] begin in this text, and how wide they are. */
    private fun SemanticsNodeInteraction.placeOf(words: String): Pair<Float, Float> {
        val layouts = mutableListOf<TextLayoutResult>()
        performSemanticsAction(SemanticsActions.GetTextLayoutResult) { layoutOf -> check(layoutOf(layouts)) }
        val layout = layouts.single()
        val from = layout.layoutInput.text.indexOf(words)
        val left = layout.getHorizontalPosition(from, usePrimaryDirection = true)
        return left to layout.getHorizontalPosition(from + words.length, usePrimaryDirection = true) - left
    }

    private companion object {
        const val LAST = "All 51 tests pass."
    }
}
