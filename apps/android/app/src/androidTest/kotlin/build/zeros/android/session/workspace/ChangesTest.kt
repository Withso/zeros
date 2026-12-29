package build.zeros.android.session.workspace

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pinch
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.endSwipe
import build.zeros.android.pressBack
import build.zeros.android.session.above.HUGE_WORD
import build.zeros.android.session.above.assertHugeWordIsBroken
import build.zeros.android.swipeBack
import build.zeros.core.changes.ChangedFiles
import build.zeros.core.changes.Comparison
import build.zeros.core.changes.FileChange
import build.zeros.core.changes.FileContent
import build.zeros.core.changes.FileRow
import build.zeros.core.changes.LineKind
import build.zeros.core.changes.OpenFile
import build.zeros.core.changes.PullRequestRefusal
import build.zeros.core.changes.TurnPullRequest
import build.zeros.core.changes.Wakefulness
import build.zeros.core.home.PullRequestState
import build.zeros.design.ZerosTheme
import build.zeros.session.workspace.TurnChangesBox
import build.zeros.session.workspace.WorkspaceAsleepPage
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

private const val LEAD = "ActivityLead.swift"

@RunWith(AndroidJUnit4::class)
class ChangesTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage by lazy { WorkspaceStage(compose) }
    private val changes = FakeChanges()

    private fun show(change: FakeChanges.() -> Unit = {}) {
        changes.change()
        stage.show { changes.Pages() }
    }

    private fun text(text: String) = compose.onNodeWithText(text)

    private fun button(label: String) = compose.onNodeWithContentDescription(label)

    private fun line(text: String) = compose.onNodeWithText(text, substring = true)

    @Test
    fun aFileOpensAndBackLeadsToTheList() {
        show()
        text(LEAD).performClick()
        text("1 of 5 · +6 −2").assertIsDisplayed()
        line("easing: .desktop,").assertIsDisplayed()

        compose.pressBack()
        text("5 files · +149 −105").assertIsDisplayed()
        assertEquals(false, changes.wasLeft)
        text(LEAD).performClick()
        button("Back").performClick()
        text("Changes").assertIsDisplayed()
        button("Back").performClick()
        assertTrue(changes.wasLeft)
    }

    @Test
    fun aSwipeBackShowsTheListBehindTheFile() {
        show()
        text(LEAD).performClick()

        compose.swipeBack(progress = .6f)
        stage.save("changes-swipe")
        compose.endSwipe(turnsRound = true)
        line("easing: .desktop,").assertIsDisplayed()

        compose.swipeBack(progress = .6f)
        compose.endSwipe()
        text("5 files · +149 −105").assertIsDisplayed()
        text(LEAD).performClick()
        text("1 of 5 · +6 −2").assertIsDisplayed()
    }

    @Test
    fun theArrowsLeadThroughAllFiles() {
        show()
        text(LEAD).performClick()
        button("The file before").assertIsNotEnabled()
        repeat(4) { button("The next file").assertIsEnabled().performClick() }

        text("OldEasingTests.swift").assertIsDisplayed()
        text("5 of 5 · +0 −3").assertIsDisplayed()
        button("The next file").assertIsNotEnabled().performClick()
        button("The file before").assertIsEnabled().performClick()
        text("puzzle-vectors.json").assertIsDisplayed()
    }

    @Test
    fun aComparisonIsChosen() {
        show()
        text("Whole branch").assertIsSelected()
        text("Not saved yet").performClick()

        text("Not saved yet").assertIsSelected()
        assertEquals(listOf("NotSaved"), changes.asked)
        changes.state = changes.state.copy(comparisons = listOf(Comparison.WholeBranch, Comparison.NotSaved))
        text("This turn").assertDoesNotExist()
    }

    @Test
    fun rowsSayWhatHappenedToAFile() {
        show()
        text(LEAD).assert(hasStateDescription("Changed")).assertHasClickAction().assertHeightIsAtLeast(43.dp)
        text("Easing.swift").assert(hasStateDescription("New"))
        text("OldEasingTests.swift").assert(hasStateDescription("Deleted"))
        text("$IOS/Tests").assert(isHeading())
    }

    @Test
    fun whoeverMayOnlyLookCantOpenFiles() {
        show {
            state =
                state.copy(
                    comparison = Comparison.ThisTurn,
                    comparisons = listOf(Comparison.ThisTurn),
                    wakefulness = Wakefulness.Closed,
                    opensFiles = false,
                )
        }
        text(LEAD).assertHasNoClickAction()
        button("More").performClick()
        text("Refresh").assertDoesNotExist()
        text("Copy branch name").assertIsDisplayed()
    }

    @Test
    fun theMenuRefreshesCopiesAndOpens() {
        show()
        button("More").performClick()
        text("Refresh").performClick()
        text("Refresh").assertDoesNotExist()
        button("More").performClick()
        text("Copy branch name").performClick()
        button("More").performClick()
        text("Open on GitHub").performClick()

        assertEquals(listOf("refresh", "copy run-stream", "open https://github.com/withso/zeros"), changes.asked)
        button("More").performClick()
        stage.save("changes-menu")
        compose.pressBack()
        text("Open on GitHub").assertDoesNotExist()
        text(LEAD).assertIsDisplayed()
    }

    @Test
    fun aPullRefreshesTheList() {
        val answer = CompletableDeferred<Unit>()
        show { this.answer = answer }
        compose.onRoot().performTouchInput {
            swipe(Offset(centerX, height * .3f), Offset(centerX, height * .7f), 400)
        }
        compose.waitUntil { "refresh" in changes.asked }
        text(LEAD).assertIsDisplayed()
        answer.complete(Unit)
        compose.waitForIdle()
        assertEquals(listOf("refresh"), changes.asked)
    }

    @Test
    fun anOldListSaysThatItIsOld() {
        show { state = state.copy(failure = ChangesSamples.failure) }
        text(LEAD).assertIsDisplayed()
        stage.save("changes-old")
        text("Not up to date").performClick()
        assertEquals(listOf("refresh"), changes.asked)
    }

    @Test
    fun aListThatCantBeReadIsTriedAgain() {
        val answer = CompletableDeferred<Unit>()
        show {
            this.answer = answer
            state = state.copy(files = null, failure = ChangesSamples.failure)
        }
        text("Couldn’t load the changes").assertIsDisplayed()
        text("Try again").performClick()
        text("Try again").assertIsNotEnabled()
        changes.state = ChangesSamples.state
        answer.complete(Unit)
        text(LEAD).assertIsDisplayed()
    }

    @Test
    fun theFirstReadShowsTheLoader() {
        show { state = state.copy(files = null, isLoading = true) }
        button("Loading the changes").assertIsDisplayed()
        stage.save("changes-loading")
    }

    @Test
    fun nothingChanged() {
        show { state = state.copy(files = ChangedFiles(emptyList())) }
        text("No changes").assertIsDisplayed()
        text("Whole branch").assertIsDisplayed()
        stage.save("changes-none")
    }

    @Test
    fun aWorkspaceThatSleepsStartsOnlyWhenAsked() {
        show { state = state.copy(files = null, wakefulness = Wakefulness.Asleep) }
        text("The workspace is asleep").assertIsDisplayed()
        stage.save("changes-asleep")
        text("Start").performClick()

        assertEquals(listOf("start"), changes.asked)
        text("Starting workspace…").assertIsDisplayed()
        text("Start").assertIsNotEnabled()
        changes.state = changes.state.copy(wakefulness = Wakefulness.Failed)
        text("Couldn’t start the workspace").assertIsDisplayed()
        text("Try again").performClick()
        assertEquals(listOf("start", "start"), changes.asked)
        changes.state = ChangesSamples.state
        text(LEAD).assertIsDisplayed()
    }

    @Test
    fun theAgentIsAskedForAPullRequestOnce() {
        show { state = state.copy(offersPullRequest = true) }
        text("Create PR").assertHeightIsAtLeast(40.dp).performClick()
        text("Create PR").assertIsNotEnabled()
        assertEquals(listOf("pull request"), changes.asked)

        changes.state =
            changes.state.copy(isAskingForPullRequest = false, refusal = PullRequestRefusal.FirstCommitMissing(null))
        text("Push the first commit to the repository’s default branch first").assertIsDisplayed()
        stage.save("changes-refused")
        changes.state = changes.state.copy(refusal = PullRequestRefusal.NotConnected)
        text("Connect GitHub to create this pull request").assertIsDisplayed()
        changes.state = changes.state.copy(offersPullRequest = false)
        text("Create PR").assertDoesNotExist()
    }

    @Test
    fun filesWithoutLinesSayWhy() {
        show()

        fun shows(
            content: FileContent,
            words: String,
        ) {
            changes.state = changes.state.copy(file = ChangesSamples.open(0, content))
            text(words).assertIsDisplayed()
        }
        shows(FileContent.Binary, "Binary file — preview not available")
        shows(FileContent.TooLarge(12_345_678), "File too large to preview (12.3 MB)")
        shows(FileContent.TooLarge(null), "File too large to preview")
        shows(FileContent.SameText("old.kt"), "Renamed from old.kt")
        shows(FileContent.SameText(null), "No textual changes")
        shows(FileContent.Gone, "File no longer exists on disk")
        shows(FileContent.Refused, "This file can’t be shown")
        shows(FileContent.Lines(emptyList(), 0), "This file is empty")
    }

    @Test
    fun aFileWaitsForTheWorkspaceAndCanFail() {
        show { state = state.copy(file = ChangesSamples.open(0, content = null)) }
        button("Loading the file").assertIsDisplayed()

        changes.state = changes.state.copy(wakefulness = Wakefulness.Asleep)
        text("The workspace is asleep").assertIsDisplayed()
        val failed = ChangesSamples.open(0, content = null).copy(failure = ChangesSamples.failure)
        changes.state = changes.state.copy(wakefulness = Wakefulness.Awake, file = failed)
        text("Couldn’t load the file").assertIsDisplayed()
        text("Try again").performClick()
        assertEquals(listOf("refresh"), changes.asked)
    }

    @Test
    fun allLinesMoveToTheSideTogether() {
        val long = "x".repeat(2_000) + "END"
        val rows = ChangesSamples.lines(1, long, "short") + FileRow.Gap(3) + ChangesSamples.lines(6, "below")
        show { state = state.copy(file = ChangesSamples.open(0, FileContent.Lines(rows, long.length))) }
        val gap = text("3 lines without a change").getUnclippedBoundsInRoot()

        repeat(2) {
            compose.onRoot().performTouchInput {
                swipe(
                    Offset(width * .9f, centerY),
                    Offset(width * .2f, centerY),
                    200,
                )
            }
        }
        compose.waitForIdle()

        val left =
            compose
                .onNode(
                    hasText("short", substring = true),
                    useUnmergedTree = true,
                ).getUnclippedBoundsInRoot()
                .left
        val below =
            compose
                .onNode(
                    hasText("below", substring = true),
                    useUnmergedTree = true,
                ).getUnclippedBoundsInRoot()
                .left
        assertTrue("$left", left < (-100).dp)
        assertEquals(left, below)
        assertEquals(gap, text("3 lines without a change").getUnclippedBoundsInRoot())
        stage.save("changes-sideways")
    }

    /** Drags all lines to the left, with one finger or with two that stay as far apart as they are. */
    private fun dragToTheLeft(fingers: Int = 1) {
        compose.onRoot().performTouchInput {
            repeat(fingers) { down(it, Offset(width * .8f, height * (.4f + .2f * it))) }
            repeat(10) {
                repeat(fingers) { finger -> updatePointerBy(finger, Offset(-width * .06f, 0f)) }
                move()
            }
            // Without speed, so that nothing goes on by itself.
            advanceEventTime(500)
            repeat(fingers) { up(it) }
        }
        compose.waitForIdle()
    }

    @Test
    fun linesThatFitStayWhereTheyAre() {
        val rows = ChangesSamples.lines(1, "short", "lines")
        show { state = state.copy(file = ChangesSamples.open(0, FileContent.Lines(rows, "short".length))) }
        val short = { compose.onNode(hasText("short", substring = true), useUnmergedTree = true) }
        val before = short().getUnclippedBoundsInRoot()
        dragToTheLeft()
        assertEquals(before, short().getUnclippedBoundsInRoot())
        dragToTheLeft(fingers = 2)
        assertEquals(before, short().getUnclippedBoundsInRoot())
        assertEquals(1f, changes.textSize.scale)
        val range = compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.HorizontalScrollAxisRange))
        assertEquals(0f, range.fetchSemanticsNode().config[SemanticsProperties.HorizontalScrollAxisRange].maxValue())
    }

    @Test
    fun theLongestLineCanBeReadToItsEndAndNoFurther() {
        val long = "x".repeat(97) + "END"
        val rows = ChangesSamples.lines(1, long)
        show { state = state.copy(file = ChangesSamples.open(0, FileContent.Lines(rows, long.length))) }
        val page = compose.onRoot().getUnclippedBoundsInRoot()
        for (fingers in listOf(1, 2)) {
            repeat(6) { dragToTheLeft(fingers) }
            val right =
                compose
                    .onNode(
                        hasText("END", substring = true),
                        useUnmergedTree = true,
                    ).getUnclippedBoundsInRoot()
                    .right
            // The lines end as far from the edge as they begin.
            assertEquals("$fingers", page.right.value - 12, right.value, 2f)
        }
    }

    @Test
    fun twoFingersChangeTheTextOfEveryFile() {
        show()
        text(LEAD).performClick()
        val before = line("easing: .desktop,").getUnclippedBoundsInRoot()
        compose.onRoot().performTouchInput {
            val middle = Offset(centerX, height * .4f)
            pinch(
                start0 = middle - Offset(0f, 60f),
                end0 = middle - Offset(0f, 120f),
                start1 = middle + Offset(0f, 60f),
                end1 = middle + Offset(0f, 120f),
            )
        }
        compose.waitForIdle()

        assertTrue("${changes.textSize.scale}", changes.textSize.scale > 1.3f)
        val after = line("easing: .desktop,").getUnclippedBoundsInRoot()
        assertTrue(after.bottom - after.top > (before.bottom - before.top) * 1.3f)
        stage.save("changes-pinched")
        val scale = changes.textSize.scale
        button("The next file").performClick()
        assertEquals(scale, changes.textSize.scale)
    }

    @Test
    fun aTurnedPhoneShowsTheListWhereItWas() {
        val many = List(60) { ChangesSamples.file("folder/file-$it.kt") }
        changes.state = changes.state.copy(files = ChangedFiles(many))
        val phone = StateRestorationTester(compose)
        phone.setContent { ZerosTheme { changes.Pages() } }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("file-40.kt"))
        text("file-0.kt").assertDoesNotExist()

        phone.emulateSavedInstanceStateRestore()
        text("file-40.kt").assertIsDisplayed()

        // The other comparisons begin at their top.
        text("Not saved yet").performClick()
        text("file-0.kt").assertIsDisplayed()
        text("Whole branch").performClick()
        text("file-40.kt").assertIsDisplayed()
    }

    @Test
    fun hugeNamesAreBroken() {
        val moved = ChangesSamples.file("folder/$HUGE_WORD/$HUGE_WORD.kt").copy(oldPath = HUGE_WORD)
        val refusal = PullRequestRefusal.FirstCommitMissing(HUGE_WORD)
        changes.state =
            changes.state.copy(files = ChangedFiles(listOf(moved)), offersPullRequest = true, refusal = refusal)
        var pullRequest by mutableStateOf<TurnPullRequest?>(null)
        stage.fontScale = 2f
        stage.show {
            val shown = pullRequest
            if (shown == null) changes.Pages() else TurnChangesBox(ChangedFiles(listOf(moved)), shown, {}, {})
        }
        compose.assertHugeWordIsBroken()

        for (content in listOf(ChangesSamples.lines, FileContent.SameText(HUGE_WORD))) {
            changes.state = changes.state.copy(file = OpenFile(moved, content = content))
            compose.waitForIdle()
            compose.assertHugeWordIsBroken()
        }

        pullRequest = TurnPullRequest(412, HUGE_WORD, PullRequestState.Open)
        compose.waitForIdle()
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun changedLinesSayWhatHappened() {
        show { state = state.copy(file = ChangesSamples.open(0)) }
        line("waiting ?").assert(hasStateDescription("Removed"))
        line("easing: .desktop,").assert(hasStateDescription("Added"))
        line("RepositoryLogo").assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.StateDescription))
    }

    @Test
    fun aHugeFileScrollsToItsEnd() {
        val count = 20_000
        val rows = List(count) { FileRow.Line(LineKind.Added, it + 1, "line ${it + 1} of the file") }
        show { state = state.copy(file = ChangesSamples.open(0, FileContent.Lines(rows, 24, isCut = true))) }
        line("line 1 of the file").assertIsDisplayed()

        compose
            .onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.HorizontalScrollAxisRange))
            .performScrollToIndex(count)

        text("Too large to show the rest").assertIsDisplayed()
        line("line 20000 of the file").assertIsDisplayed()
        stage.save("changes-huge")
    }

    @Test
    fun largeTextStaysReadable() {
        stage.fontScale = 2f
        val long = "A name that is so long that it needs more than one line.swift"
        show {
            val files =
                ChangesSamples.files.files +
                    ChangesSamples.file("a/very/long/way/to/the/folder/$long", FileChange.Renamed)
            state = state.copy(files = ChangedFiles(files), offersPullRequest = true)
        }
        text("Not saved yet").assertIsDisplayed()
        text(LEAD).assertIsDisplayed()
        stage.save("changes-large")
        text(LEAD).performClick()
        line("RepositoryLogo").assertIsDisplayed()
        stage.save("changes-large-file")
        val lines = listOf("waiting ?", "on ?", "easing:").map { line(it).getUnclippedBoundsInRoot() }
        assertEquals(lines[0].bottom, lines[1].top)
        assertEquals(lines[1].bottom, lines[2].top)
    }

    @Test
    fun everythingIsLargeEnoughToTouchAndHasAName() {
        show { state = state.copy(offersPullRequest = true) }
        text("Changes").assert(isHeading())
        assertEquals(2 + Comparison.entries.size + ChangesSamples.files.files.size + 1, touched())
        text(LEAD).performClick()
        text(LEAD).assert(isHeading())
        assertEquals(3, touched())
        changes.state =
            changes.state.copy(wakefulness = Wakefulness.Asleep, file = ChangesSamples.open(0, content = null))
        assertEquals(4, touched())
    }

    /** How many buttons and rows there are. */
    private fun touched(): Int {
        compose.waitForIdle()
        val least = with(compose.density) { 48.dp.toPx() } - 1
        val nodes = compose.onAllNodes(hasClickAction()).fetchSemanticsNodes()
        for (node in nodes) {
            val name =
                node.config.getOrNull(SemanticsProperties.ContentDescription)
                    ?: node.config.getOrNull(SemanticsProperties.Text)
            assertTrue("${node.config}", !name.isNullOrEmpty())
            val area = node.touchBoundsInRoot
            assertTrue("$name is ${area.height} high", area.height >= least)
        }
        return nodes.size
    }

    @Test
    fun theBoxOfATurnStaysReadableInLargeText() {
        stage.fontScale = 2f
        stage.show {
            TurnChangesBox(
                files = ChangesSamples.files,
                pullRequest = TurnPullRequest(412, "Working rows use the run stream", PullRequestState.Open),
                onChanges = {},
                onPullRequest = {},
            )
        }
        for (words in listOf("5 files changed", "+149 −105", "Open")) {
            compose.onNodeWithText(words, useUnmergedTree = true).assertIsDisplayed()
        }
        stage.save("changes-box-large")
    }

    @Test
    fun longNamesStayInOneLine() {
        val long = "a-name-that-is-so-long-that-it-does-not-fit-into-one-line-of-the-phone.swift"
        show {
            state =
                state.copy(
                    files =
                        ChangedFiles(
                            listOf(
                                ChangesSamples.file("a/$long/of/a/folder/$long", additions = 12_345, deletions = 6_789),
                            ),
                        ),
                )
        }
        val row = text(long).getUnclippedBoundsInRoot()
        assertTrue(row.bottom - row.top < 48.dp)
        stage.save("changes-long")
    }

    @Test
    fun aStartThatFailsOnTheFileOfTheChatSaysSo() {
        // Its server never answers.
        stage.show { WorkspaceAsleepPage(ChangesSamples.rememberSleep()) }
        text("The workspace is asleep").assertIsDisplayed()
        text("Start").performClick()
        text("Couldn’t start the workspace").assertIsDisplayed()
        text("Try again").assertIsDisplayed()
    }

    @Test
    fun whoeverCanNotStartTheWorkspaceIsNotOfferedIt() {
        stage.show { WorkspaceAsleepPage(ChangesSamples.rememberSleep(viewer = "someone else")) }
        text("This file can’t be shown").assertIsDisplayed()
        text("Start").assertDoesNotExist()
    }

    @Test
    fun theBoxOfATurnOpensBoth() {
        var files by mutableStateOf(ChangesSamples.files)
        var state by mutableStateOf<PullRequestState?>(PullRequestState.Merged)
        val opened = mutableListOf<String>()
        stage.show {
            TurnChangesBox(
                files = files,
                pullRequest = TurnPullRequest(412, "Working rows use the run stream", state),
                onChanges = { opened += "changes" },
                onPullRequest = { opened += "pull request" },
            )
        }
        text("5 files changed").performClick()
        line("#412").performClick()
        assertEquals(listOf("changes", "pull request"), opened)
        for (word in PullRequestState.entries) {
            state = word
            text(word.name).assertIsDisplayed()
        }
        state = null
        line("#412 Working rows").assertIsDisplayed()
        for (word in PullRequestState.entries) text(word.name).assertDoesNotExist()
        files = ChangedFiles(ChangesSamples.files.files.take(1))
        text("1 file changed").assertIsDisplayed()
        files = ChangedFiles(emptyList())
        text("#412", substring = true).assertDoesNotExist()
    }

    private fun text(
        text: String,
        substring: Boolean,
    ) = compose.onNodeWithText(text, substring)
}
