package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTouchInput
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.cloud.SampleApp
import build.zeros.android.cloud.SampleChat
import build.zeros.android.cloud.SampleMessages.agent
import build.zeros.android.cloud.SampleMessages.by
import build.zeros.android.cloud.SampleMessages.editing
import build.zeros.android.cloud.SampleMessages.helping
import build.zeros.android.cloud.SampleMessages.person
import build.zeros.android.cloud.SampleMessages.reading
import build.zeros.android.cloud.SampleMessages.running
import build.zeros.android.cloud.SampleMessages.thought
import build.zeros.android.cloud.SampleRefusal
import build.zeros.android.cloud.SampleScenes
import build.zeros.android.cloud.text
import build.zeros.android.pressBack
import build.zeros.core.live.LiveState
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.RuleChain
import org.junit.rules.TestRule
import org.junit.runner.RunWith
import java.time.Instant

@RunWith(AndroidJUnit4::class)
class LiveRowsTest {
    private val compose = createAndroidComposeRule<ComponentActivity>()
    private val app = SampleApp(compose)

    @get:Rule
    val rules: TestRule = RuleChain.outerRule(compose).around(app)

    private val cloud = app.cloud
    private val workspace = cloud.running
    private val chat = workspace.chats.first().let { SampleChat(it.id, it.title, Instant.now(), emptyList()) }

    init {
        workspace.chats = listOf(chat) + workspace.chats.drop(1)
    }

    private val reads get() = cloud.frames.count { it.text("op") in setOf("messages.window", "messages.changes") }

    private fun open() {
        shown(workspace.name)
        compose.onNodeWithText(workspace.name).performClick()
    }

    private fun begin(question: String = "now make it faster") {
        cloud.say(chat, person(question))
        cloud.status(chat, LiveState.Working)
        app.start()
        open()
        shown(question)
        app.waitUntil { cloud.isConnected(workspace) }
    }

    private fun shown(words: String) {
        app.waitUntil {
            compose.onAllNodes(hasText(words, substring = true)).fetchSemanticsNodes().any { it.layoutInfo.isPlaced }
        }
    }

    private fun save(frame: String) {
        compose.waitForIdle()
        Screenshots.save(
            compose
                .onAllNodes(isRoot())
                .onFirst()
                .captureToImage()
                .asAndroidBitmap(),
            "session-$frame-live",
        )
    }

    @Test
    fun wordsArriveBeforeHistoryAndStayWhenItCatchesUp() {
        begin()
        val revision = chat.revision
        cloud.stream(chat, agent("The loader", "answer"))
        shown("The loader")
        cloud.stream(chat, agent("The loader is faster", "answer"))
        shown("The loader is faster")
        assertEquals(revision, chat.revision)
        compose.onNodeWithText("The loader").assertDoesNotExist()
        val mark = compose.onNodeWithContentDescription("Writing").assertIsDisplayed().fetchSemanticsNode()
        val answer = compose.onNodeWithText("The loader is faster").fetchSemanticsNode()
        check(mark.boundsInRoot.top >= answer.boundsInRoot.bottom)
        cloud.say(chat)
        cloud.status(chat, LiveState.Idle)
        app.waitUntil { compose.onAllNodes(hasContentDescription("Writing")).fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithText("The loader is faster").assertIsDisplayed()
    }

    @Test
    fun unfinishedMarkdownStaysReadable() {
        begin(QUESTION)
        cloud.stream(chat, *edits(), command("All passed", isDone = true))

        fun write(text: String) = cloud.stream(chat, agent(text, "answer"))
        val start = "Done. Working rows now use the run stream, with the easing of the Mac.\n\nWhat changed:\n\n"
        write(start + "- [ActivityLead.swift](/work/App/Act")
        shown("What changed")
        compose.onNodeWithText("/work/App/Act", substring = true).assertDoesNotExist()
        val words =
            start + "- [ActivityLead.swift](/work/App/ActivityLead.swift) picks the stream while an agent works\n" +
                "- `PuzzleGlyph.swift` has the new curve\n- The snapshots are made aga"
        write(words)
        shown("The snapshots are made aga")
        save("031")
        val table = words + "in\n\n| Check | Result |\n| --- | --- |\n"
        write(table + "| Tests | Pa")
        shown("Check")
        compose.onNodeWithText("Tests").assertDoesNotExist()
        write(table + "| Tests | Passed |\n\n```swift\nlet seed = 2\n``")
        shown("Passed")
        shown("let seed = 2")
        compose.onNodeWithText("``", substring = true).assertDoesNotExist()
    }

    @Test
    fun theListFollowsUntilThePersonScrollsAway() {
        cloud.say(chat, *SampleScenes.history(40))
        begin()
        val long = (1..60).joinToString("\n\n") { "Paragraph $it." }
        cloud.stream(chat, agent(long, "answer"))
        shown("Paragraph 60.")
        cloud.stream(chat, agent("$long\n\nAt the bottom.", "answer"))
        shown("At the bottom.")
        compose.onNodeWithContentDescription("Writing").assertIsDisplayed()
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(20)
        val newest = "Go to the newest message"
        compose.onNodeWithContentDescription(newest).assertIsDisplayed()

        fun positions() =
            compose
                .onAllNodes(hasText("answer ", substring = true))
                .fetchSemanticsNodes()
                .filter { it.layoutInfo.isPlaced }
                .map { it.id to it.boundsInRoot }
        val before = positions()
        check(before.isNotEmpty())
        cloud.stream(
            chat,
            agent("$long\n\nAt the bottom.\n\nEven more.", "answer"),
            reading("/work/Next.kt", isDone = false),
        )
        shown("New activity")
        assertEquals(before, positions())
        compose.onNodeWithText("New activity").performClick()
        shown("Even more.")
        shown("Reading Next.kt")
    }

    @Test
    fun aGrowingAnswerReleasesItsSelection() {
        begin()
        cloud.stream(chat, agent("A sentence", "answer"))
        shown("A sentence")
        compose.onNodeWithText("A sentence").performTouchInput { longClick() }
        shown("Select text")
        compose.onNodeWithText("Select text").performClick()
        app.waitUntil { compose.onAllNodes(hasText("Select text")).fetchSemanticsNodes().isEmpty() }
        cloud.stream(chat, agent("A sentence grows", "answer"))
        shown("A sentence grows")
        compose.pressBack()
        shown(cloud.asleep.name)
    }

    @Test
    fun theHistoryStaysUntilTheWindowMeetsIt() {
        begin()

        fun refreshes() =
            cloud.requests.count { it.path.endsWith("/history") && it.body.text("op") == "messages.since" }
        val before = refreshes()
        cloud.stream(chat, *SampleScenes.history(25))
        app.waitUntil { refreshes() > before }
        compose.onNodeWithText("now make it faster").assertIsDisplayed()
        compose.onNodeWithText("answer 24").assertDoesNotExist()
        cloud.say(chat)
        shown("answer 24")
    }

    @Test
    fun aRowTooLargeForThePhoneDoesNotReplaceTheLastWordsWithAStub() {
        begin()
        cloud.stream(chat, agent("A start", "answer"))
        shown("A start")
        val before = reads
        cloud.stream(chat, agent("A start" + " and more".repeat(470_000), "answer"))
        app.waitUntil { reads >= before + 3 }
        compose.waitForIdle()
        compose.onNodeWithText("A start").assertIsDisplayed()
        assertEquals(before + 3, reads)
        check(cloud.isConnected(workspace))
    }

    @Test
    fun aRefusedReadLeavesTheHistoryInCharge() {
        cloud.operations["messages.window"] = { _, _ -> throw SampleRefusal(403, "forbidden") }
        begin()
        app.waitUntil { reads > 0 }
        cloud.say(chat, agent("From history"))
        shown("From history")
        assertEquals(1, reads)
    }

    private fun edits() =
        arrayOf(
            editing("/work/App/ActivityLead.swift", 56, "-style: .agent", "+style: .stream", "+easing: .desktop"),
            editing("/work/App/PuzzleGlyph.swift", 118, "-let curve = easeInOut", "+let curve = desktop"),
        )

    private fun command(
        output: String,
        isDone: Boolean = false,
    ) = running("cd apps/ios && pnpm test:ios --sizes compact,regular", "Run the iOS tests", output, "run", isDone)

    @Test
    fun currentWorkChangesWhileHistoryWaits() {
        begin(QUESTION)
        cloud.stream(chat, thought("The easing on the desktop is different."))
        shown("Thinking")
        save("029")
        val path = "/work/App/PuzzleGlyph.swift"
        cloud.stream(chat, reading(path, "read", isDone = false))
        shown("Reading PuzzleGlyph.swift")
        cloud.stream(
            chat,
            reading(path, "read"),
            reading("/work/App/ActivityLead.swift"),
            reading("/work/Tests/PuzzleVectorTests.swift"),
            reading("/work/desktop/run-stream.tsx"),
            agent("I’ll switch the rows and take the easing from the desktop source."),
            *edits(),
            agent("Both files are changed. Now I check it with the tests on both text sizes."),
            command("Starting"),
        )
        shown("Running the iOS tests")
        shown("Edited 2 files")
        save("030")
    }

    @Test
    fun stepsAndOutputChangeInTheOpenSheet() {
        begin(QUESTION)
        val first = "✓ ZerosCoreTests     39 passed"
        cloud.stream(chat, *edits(), command(first))
        shown("Running the iOS tests")
        compose.onNodeWithText("Running the iOS tests", substring = true).performClick()
        shown("Edited PuzzleGlyph.swift")
        save("032")
        compose.onAllNodesWithText("Running the iOS tests").onLast().performClick()
        shown("ZerosCoreTests")
        val output = "$first\n✓ PuzzleVectorTests  12 passed\n  HomeFramesTests    31 of 55\n  running testCompactView…"
        cloud.stream(chat, command(output))
        shown("running testCompactView")
        save("034")
        compose.onAllNodesWithText("Running the iOS tests").onLast().performClick()
        cloud.stream(chat, command(output, isDone = true), reading("/work/App/Report.swift"))
        shown("Read Report.swift")
        shown("Ran the iOS tests")
    }

    @Test
    fun aHelperChangesBeforeTheMirror() {
        begin("check that Android has the same rows")
        val helper = helping("Check the Android rows", "Compare the rows.")
        cloud.stream(
            chat,
            reading("/work/App/ActivityLead.swift"),
            reading("/work/App/PuzzleGlyph.swift"),
            agent("I’ll let a helper compare the two, and run the tests meanwhile."),
            helper,
        )
        shown("Check the Android rows")
        cloud.stream(chat, reading("/work/App/HomeRow.kt", isDone = false).by(helper), command("Starting"))
        shown("Reading HomeRow.kt")
        shown("Running the iOS tests")
        save("037")
    }

    @Test
    fun onlyTheChatInFrontReadsAndItCatchesUpAfterEachReturn() {
        begin()
        cloud.stream(chat, agent("One", "answer"))
        shown("One")
        val first = reads
        cloud.stream(workspace.chats.last(), agent("Elsewhere"))
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(first, reads)
        val activity = compose.activityRule.scenario
        activity.moveToState(Lifecycle.State.CREATED)
        cloud.stream(chat, agent("One two", "answer"))
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(first, reads)
        activity.moveToState(Lifecycle.State.RESUMED)
        shown("One two")
        cloud.isOnline = false
        compose.mainClock.advanceTimeBy(60_000)
        compose.onNodeWithText("One two").assertIsDisplayed()
        cloud.stream(chat, agent("One two three", "answer"))
        cloud.isOnline = true
        shown("One two three")
        compose.onNodeWithContentDescription("Back").performClick()
        shown(workspace.name)
        val last = reads
        cloud.stream(chat, agent("One two three four", "answer"))
        compose.mainClock.advanceTimeBy(1_000)
        assertEquals(last, reads)
        open()
        shown("One two three four")
        cloud.sleep(workspace)
        compose.mainClock.advanceTimeBy(1_000)
        cloud.wake(workspace)
        cloud.stream(chat, agent("One two three four five", "answer"))
        shown("One two three four five")
    }

    private companion object {
        const val QUESTION = "use run stream for the working rows, and match the desktop easing"
    }
}
