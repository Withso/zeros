package build.zeros.android.session.workspace

import android.content.ClipboardManager
import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.pressBack
import build.zeros.android.session.above.HUGE_WORD
import build.zeros.android.session.above.assertHugeWordIsBroken
import build.zeros.core.ServerValue
import build.zeros.core.pulls.BranchGap
import build.zeros.core.pulls.CheckLog
import build.zeros.core.pulls.CheckLogLine
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.CheckPermission
import build.zeros.core.pulls.MergeFailure
import build.zeros.core.pulls.MergeMethod
import build.zeros.core.pulls.MergeOffer
import build.zeros.core.pulls.MissingChecks
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestChecks
import build.zeros.core.pulls.PullRequestFailure
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullRequestReview
import build.zeros.core.pulls.PullRequestStanding
import build.zeros.core.pulls.ReviewVerdict
import build.zeros.design.ZerosTheme
import kotlinx.coroutines.CompletableDeferred
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** What taps, Back, large text and a screen reader do on the page of a pull request. */
@RunWith(AndroidJUnit4::class)
class PullsTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val stage = WorkspaceStage(compose)
    private val pulls = FakePulls()

    @After
    fun restoreText() = compose.useTextSizeOfThePhone()

    private fun show(state: PullRequestPageState) {
        pulls.state = state
        stage.show { pulls.Page() }
    }

    private fun text(text: String) = compose.onNodeWithText(text, substring = true)

    private fun isGone(text: String) = compose.onAllNodesWithText(text, substring = true).assertCountEquals(0)

    private fun button(label: String) = compose.onNodeWithContentDescription(label)

    private fun inDialog(text: String) = compose.onNode(hasText(text) and hasAnyAncestor(isDialog()))

    private fun takeCalls(): List<String> {
        compose.waitForIdle()
        return pulls.calls.toList().also { pulls.calls.clear() }
    }

    // The page

    @Test
    fun barAndFilesLeadOn() {
        show(PullRequestPageState(PullsSamples.open))
        button("Close").performClick()
        text("#412").performClick()
        text("Files changed").performClick()
        assertEquals(listOf("back", "open ${PullsSamples.URL}", "changes"), takeCalls())
        for (name in listOf("Working rows use the run stream", "Workspace status")) text(name).assert(isHeading())
        // Nothing to do here but to read.
        compose.onNodeWithText("Merge").assertDoesNotExist()
        isGone("Resolve")
    }

    @Test
    fun aScreenReaderHearsWhatTheIconsShow() {
        show(PullRequestPageState(PullsSamples.open))
        compose.onNodeWithText("Checks").performClick()
        text("Unit tests").assert(hasStateDescription("Passed")).assert(hasText("48s", substring = true))
        text("Android build").assert(hasStateDescription("Running")).assert(hasText("1m 40s", substring = true))
        compose.pressBack()
        text("Activity").performClick()
        text("Maya").assert(hasText("Asked", substring = true))
    }

    @Test
    fun aRunningCheckCountsUp() {
        show(PullRequestPageState(PullsSamples.open))
        compose.onNodeWithText("Checks").performClick()
        text("2m 04s").assertIsDisplayed()
        pulls.now = PullsSamples.NOW.plusSeconds(3)
        compose.mainClock.advanceTimeBy(1_100)
        text("2m 07s").assertIsDisplayed()
        text("48s").assertIsDisplayed()
    }

    @Test
    fun timesHaveTheirWords() {
        val checks =
            listOf(
                PullsSamples.check("Long", 3_840, CheckOutcome.Failed),
                PullsSamples.check("Stopped", 12, CheckOutcome.Failed).copy(isCancelled = true),
                PullsSamples.check("Never began", 0, CheckOutcome.Failed),
                PullsSamples.check("Deploy", 9, CheckOutcome.Waiting),
                PullsSamples.check("Skipped", 0),
                PullRequestCheck("Review", CheckOutcome.Expected),
            )
        show(PullRequestPageState(PullsSamples.pull(PullRequestStanding.NeedsAttention, checks)))
        text("1/6").assertIsDisplayed()
        compose.onNodeWithText("Checks").performClick()
        val words =
            mapOf(
                "Long" to "failed after 1h 04m",
                "Stopped" to "cancelled after 12s",
                "Never began" to "failed",
                "Deploy" to "waiting for approval",
                "Review" to "not started yet",
            )
        for ((name, end) in words) text(name).assert(hasStateDescription(end))
        text("Skipped").assert(!hasText("0s")).assert(hasStateDescription("Passed"))
    }

    @Test
    fun reviewsSayWhatEverybodySaid() {
        val verdicts = ReviewVerdict.entries.map { PullRequestReview(it.name, ServerValue.Known(it)) }
        val unknown = PullRequestReview("Zoe", ServerValue.Unknown("something_new"))
        show(
            PullRequestPageState(
                PullsSamples.pull(PullRequestStanding.Open, reviews = verdicts + unknown + PullRequestReview("", null)),
            ),
        )
        text("Activity").performClick()
        for (word in listOf("Changes requested", "Commented", "Dismissed", "Asked")) {
            compose.onNode(hasText(word)).assertIsDisplayed()
        }
        text("Zoe").assertIsDisplayed()
        isGone("something_new")
    }

    @Test
    fun conflictsNameTheirFilesOnlyWhereTheyAreKnown() {
        show(PullRequestPageState(PullsSamples.needsAttention))
        text("Conflicts with main").assertIsDisplayed()
        isGone("both sides")
        for ((files, words) in listOf(
            listOf("a/One.kt") to "One.kt was changed on both sides.",
            listOf("a/One.kt", "b/Two.kt") to "One.kt and Two.kt were changed on both sides.",
            listOf("a/One.kt", "b/Two.kt", "Three.kt") to "One.kt and 2 more files were changed on both sides.",
        )) {
            pulls.conflictingFiles = files
            compose.waitForIdle()
            text("Conflicts with main").assert(hasText(words))
        }
        pulls.conflictingFiles = emptyList()
        compose.waitForIdle()
        isGone("both sides")
    }

    @Test
    fun theAgentGetsTheJob() {
        show(PullRequestPageState(PullsSamples.needsAttention))
        text("Resolve").performClick()
        assertEquals(1, takeCalls().size)
        compose.onNodeWithText("Merge").assertDoesNotExist()

        pulls.isAgentWorking = true
        compose.waitForIdle()
        text("Resolve").assertDoesNotExist()
        text("when the agent is done").assertIsDisplayed()
    }

    // Checks

    @Test
    fun aFailedCheckOpensItsLastLines() {
        val lines = CheckLog.Lines(List(1000) { CheckLogLine("line ${it + 1}") } + PullsSamples.log.lines)
        val answer = CompletableDeferred<CheckLog>()
        pulls.onLog = { answer.await() }
        show(PullRequestPageState(PullsSamples.needsAttention))
        compose.onNodeWithText("Checks").performClick()
        text("Simulator UI").performClick()
        text("Simulator UI").assertIsDisplayed().assertHasClickAction()
        text("2 of 51 tests failed.").assertIsDisplayed()
        // The page behind it is out of reach, and the one of the check isn't.
        isGone("Resolve")
        button("Open on GitHub").performClick()
        assertEquals(listOf("log Simulator UI", "open ${PullsSamples.CHECK_URL}"), takeCalls())
        button("Loading the log").assertIsDisplayed()
        answer.complete(lines)
        compose.waitForIdle()
        text("Error: Process completed with exit code 65.").assertIsDisplayed()
        button("Open on GitHub").assertIsDisplayed()
        text("${lines.lines.size} lines").assertIsDisplayed()
        isGone("Partial log")
        compose.onAllNodesWithText("line 1").assertCountEquals(0)
        button("Copy").performClick()
        val clipboard = compose.activity.getSystemService(ClipboardManager::class.java)
        assertEquals(
            lines.lines.joinToString("\n") { it.text },
            clipboard.primaryClip
                ?.getItemAt(0)
                ?.text
                .toString(),
        )
        compose.pressBack()
        isGone("2 of 51 tests failed.")
        text("Resolve").assertIsDisplayed()
        assertEquals(emptyList<String>(), takeCalls())
    }

    @Test
    fun aLogThatIsNotThereSaysWhy() {
        var answer: CheckLog = CheckLog.Missed
        pulls.onLog = { answer }
        show(PullRequestPageState(PullsSamples.needsAttention))
        compose.onNodeWithText("Checks").performClick()
        text("Simulator UI").performClick()
        text("Couldn’t load the log").assertIsDisplayed()
        answer = CheckLog.TooLong
        text("Try again").performClick()
        text("This log is too large to show here").assertIsDisplayed()
        text("Simulator UI").performClick()

        answer = CheckLog.Lines(emptyList())
        text("Simulator UI").performClick()
        text("No output").assertIsDisplayed()
        text("Simulator UI").performClick()
        answer = CheckLog.Lines(listOf(CheckLogLine("end")), truncated = true)
        text("Simulator UI").performClick()
        text("Partial log").assertIsDisplayed()
        assertEquals(List(4) { "log Simulator UI" }, takeCalls())
    }

    @Test
    fun aCheckWithOnlyAReasonAsksForNoLog() {
        val failed = PullsSamples.check("Types", 5, CheckOutcome.Failed, reason = "3 errors")
        show(PullRequestPageState(PullsSamples.pull(PullRequestStanding.NeedsAttention, listOf(failed))))
        compose.onNodeWithText("Checks").performClick()
        text("Types").performClick()
        text("3 errors").assertIsDisplayed()
        assertEquals(emptyList<String>(), takeCalls())
        isGone("Open on GitHub")
    }

    @Test
    fun theLogFoldsWithItsCheck() {
        show(PullRequestPageState(PullsSamples.needsAttention))
        compose.onNodeWithText("Checks").performClick()
        text("Simulator UI").performClick()
        text("Simulator UI").performClick()
        compose.waitForIdle()
        isGone("2 of 51 tests failed.")
        text("Simulator UI").assertHasClickAction()
    }

    @Test
    fun aCheckThatHasOnlyALinkOpensIt() {
        val failed = PullsSamples.check("Simulator UI", 9, CheckOutcome.Failed, PullsSamples.CHECK_URL)
        val plain = PullsSamples.check("Types", 5, CheckOutcome.Failed)
        show(
            PullRequestPageState(
                PullsSamples.pull(PullRequestStanding.NeedsAttention, listOf(failed, plain, PullsSamples.lint)),
            ),
        )
        compose.onNodeWithText("Checks").performClick()
        text("Simulator UI").performClick()
        assertEquals(listOf("open ${PullsSamples.CHECK_URL}"), takeCalls())
        text("Types").assertHasNoClickAction()
        text("Lint").assertHasNoClickAction()
    }

    // Merging

    @Test
    fun mergeAsksOnceMoreAndSendsWhatWasShown() {
        val ready = PullsSamples.ready.copy(revision = PullsSamples.REVISION)
        show(PullRequestPageState(ready))
        text("Merge").performClick()
        text("Merge #412 into main?").assertIsDisplayed()
        text("Working rows use the run stream. This can’t be\u00A0undone.").assertIsDisplayed()
        inDialog("Cancel").performClick()
        compose.onAllNodes(isDialog()).assertCountEquals(0)
        assertEquals(emptyList<String>(), takeCalls())

        text("Merge").performClick()
        inDialog("Merge").assertIsDisplayed().assertIsEnabled().performClick()
        assertEquals(listOf("merge Squash head"), takeCalls())
        compose.onAllNodes(isDialog()).assertCountEquals(0)

        text("Merge").performClick()
        inDialog("Merge").assertIsDisplayed().assertIsEnabled()
        val ways = ready.merge as MergeOffer.Ways
        val newer = ways.revision.copy(head = "newer")
        pulls.show(ready.copy(revision = newer, merge = ways.copy(revision = newer)))
        compose.onAllNodes(isDialog()).assertCountEquals(0)
        assertEquals(emptyList<String>(), takeCalls())

        text("Merge").performClick()
        text("Merge #412 into main?").assertIsDisplayed()
        assertEquals(emptyList<String>(), takeCalls())
        inDialog("Merge").assertIsDisplayed().assertIsEnabled().performClick()
        assertEquals(listOf("merge Squash newer"), takeCalls())
        compose.onAllNodes(isDialog()).assertCountEquals(0)
    }

    @Test
    fun nothingIsMergedWithoutTheQuestion() {
        show(PullRequestPageState(PullsSamples.ready))
        val others = listOf("Rebase and merge", "Create a merge commit")
        for (way in listOf("Merge") + others) {
            if (way in others) button("More ways to merge").performClick()
            // The second tap finds the question over the page.
            text(way).performTouchInput { doubleClick() }
            text("Merge #412 into main?").assertIsDisplayed()
            assertEquals(emptyList<String>(), takeCalls())
            inDialog("Cancel").performClick()
            assertEquals(emptyList<String>(), takeCalls())
        }
    }

    @Test
    fun revalidationDisablesMergeAndAnOpenConfirmation() {
        val ready = PullRequestPageState(PullsSamples.ready)
        show(ready.copy(isLoading = true))
        text("Merge").assertIsNotEnabled()
        button("More ways to merge").assertIsNotEnabled()
        pulls.state = ready
        text("Merge").assertIsEnabled().performClick()
        pulls.state = ready.copy(isLoading = true)
        inDialog("Merge").assertIsNotEnabled()
        pulls.state = ready
        inDialog("Merge").assertIsEnabled().performClick()
        assertEquals(listOf("merge Squash head"), takeCalls())
    }

    @Test
    fun twoTapsOnTheAnswerAreOneMerge() {
        show(PullRequestPageState(PullsSamples.ready))
        text("Merge").performClick()
        val merge = checkNotNull(inDialog("Merge").fetchSemanticsNode().config[SemanticsActions.OnClick].action)
        // Both before the question is gone from the screen.
        compose.runOnUiThread { List(2) { merge() } }
        assertEquals(listOf("merge Squash head"), takeCalls())
        compose.onAllNodes(isDialog()).assertCountEquals(0)
    }

    @Test
    fun backCancelsTheQuestion() {
        show(PullRequestPageState(PullsSamples.ready))
        text("Merge").performClick()
        compose.pressBack(dialog = compose.onNode(isDialog()))
        compose.onAllNodes(isDialog()).assertCountEquals(0)
        assertEquals(emptyList<String>(), takeCalls())
    }

    @Test
    fun theQuestionGoesWhenItIsNoLongerReady() {
        show(PullRequestPageState(PullsSamples.ready))
        text("Merge").performClick()
        pulls.show(PullsSamples.open)
        compose.waitForIdle()
        compose.onAllNodes(isDialog()).assertCountEquals(0)
        pulls.show(PullsSamples.ready)
        compose.waitForIdle()
        compose.onAllNodes(isDialog()).assertCountEquals(0)
    }

    @Test
    fun theArrowHasTheOtherWays() {
        show(PullRequestPageState(PullsSamples.ready))
        button("More ways to merge").performClick()
        text("Rebase and merge").assertIsDisplayed()
        isGone("Squash and merge")
        // The page behind it is out of reach.
        compose.onAllNodesWithContentDescription("Close").assertCountEquals(0)
        compose.pressBack()
        isGone("Rebase and merge")

        button("More ways to merge").performClick()
        text("Create a merge commit").performClick()
        text("Merge #412 into main?").assertIsDisplayed()
        inDialog("Create a merge commit").performClick()
        assertEquals(listOf("merge Commit head"), takeCalls())
    }

    @Test
    fun oneWayToMergeHasNoArrow() {
        val ways = MergeOffer.Ways(MergeMethod.Rebase, emptyList(), PullsSamples.REVISION)
        show(PullRequestPageState(PullsSamples.ready.copy(merge = ways)))
        compose.onAllNodesWithContentDescription("More ways to merge").assertCountEquals(0)
        val label = text("Merge").fetchSemanticsNode().config[SemanticsActions.OnClick].label
        assertEquals("Rebase and merge", label)
    }

    @Test
    fun aMergeIsBusyUntilItIsDone() {
        show(PullRequestPageState(PullsSamples.ready))
        text("Merge").performClick()
        inDialog("Merge").performClick()
        takeCalls()
        pulls.state = PullRequestPageState(PullsSamples.ready, isMerging = true)
        compose.waitForIdle()
        text("Merge").assertIsNotEnabled().assert(hasStateDescription("Merging"))
        button("More ways to merge").assertIsNotEnabled()
        assertEquals(emptyList<String>(), takeCalls())

        pulls.show(PullsSamples.pull(PullRequestStanding.Merged))
        assertEquals(listOf("merged"), takeCalls())
        pulls.show(PullsSamples.pull(PullRequestStanding.Merged).copy(title = "Another title"))
        assertEquals(emptyList<String>(), takeCalls())
    }

    @Test
    fun aMergeFromElsewhereLeavesThePageOpen() {
        show(PullRequestPageState(PullsSamples.ready))
        text("Merge").performClick()
        inDialog("Merge").performClick()
        pulls.state = PullRequestPageState(PullsSamples.ready, mergeFailure = MergeFailure.NotMerged)
        takeCalls()
        pulls.show(PullsSamples.pull(PullRequestStanding.Merged))
        assertEquals(emptyList<String>(), takeCalls())
        compose.onNode(hasText("Merged")).assertIsDisplayed()
    }

    @Test
    fun everyFailedMergeHasItsSentence() {
        show(PullRequestPageState(PullsSamples.ready))
        for (failure in MergeFailure.entries) {
            pulls.state = PullRequestPageState(PullsSamples.ready, mergeFailure = failure)
            compose.waitForIdle()
            compose
                .onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.LiveRegion))
                .assertIsDisplayed()
            text("Merge").assertIsEnabled()
        }
    }

    @Test
    fun whoMayNotMergeReadsWhy() {
        show(PullRequestPageState(PullsSamples.ready.copy(merge = MergeOffer.NoPermission)))
        text("You don’t have permission to merge in withso/zeros.").assertIsDisplayed()
        pulls.show(PullsSamples.ready.copy(merge = MergeOffer.NoMethod))
        compose.waitForIdle()
        text("This repository has no merge method enabled.").assertIsDisplayed()
        compose.onAllNodes(hasText("Merge")).assertCountEquals(0)
    }

    @Test
    fun nothingIsMergedWhileTheAgentWorks() {
        pulls.isAgentWorking = true
        show(PullRequestPageState(PullsSamples.ready))
        text("Merge").assertDoesNotExist()
        button("More ways to merge").assertDoesNotExist()
        text("when the agent is done").assertIsDisplayed()
    }

    @Test
    fun whatLiesInTheWorkspaceIsSaidBeforeTheMerge() {
        val words =
            mapOf(
                BranchGap.Conflicts to "This branch has conflicts with the base branch. Resolve them first.",
                BranchGap.Uncommitted to "Commit and push the local changes first.",
                BranchGap.Diverged to "Pull the remote branch and resolve the divergence first.",
                BranchGap.Ahead to "Push the local commits first.",
                BranchGap.Behind to "Pull the remote commits first.",
            )
        show(PullRequestPageState(PullsSamples.ready))
        for (gap in BranchGap.entries) {
            pulls.show(PullsSamples.ready.copy(standing = PullRequestStanding.Open, gap = gap))
            compose.waitForIdle()
            text("Merge").assertDoesNotExist()
            button("More ways to merge").assertDoesNotExist()
            text(words.getValue(gap)).assertIsDisplayed()
        }
        // The agent may be about to do just that.
        pulls.isAgentWorking = true
        compose.waitForIdle()
        text("when the agent is done").assertIsDisplayed()
        isGone("Pull the remote commits first.")

        pulls.isAgentWorking = false
        pulls.show(PullsSamples.ready)
        compose.waitForIdle()
        text("Merge").assertIsEnabled()
        isGone("Pull the remote commits first.")
    }

    @Test
    fun theQuestionGoesWhenItMayNoLongerBeMerged() {
        show(PullRequestPageState(PullsSamples.ready))
        val begins = { pulls.isAgentWorking = true }
        val writes = { pulls.show(PullsSamples.ready.copy(gap = BranchGap.Uncommitted)) }
        for (happens in listOf(begins, writes)) {
            for (way in listOf("Merge", "Rebase and merge")) {
                if (way != "Merge") button("More ways to merge").performClick()
                text(way).performClick()
                text("Merge #412 into main?").assertIsDisplayed()
                happens()
                compose.waitForIdle()
                compose.onAllNodes(isDialog()).assertCountEquals(0)
                pulls.isAgentWorking = false
                pulls.show(PullsSamples.ready)
                compose.waitForIdle()
                compose.onAllNodes(isDialog()).assertCountEquals(0)
            }
        }
        assertEquals(emptyList<String>(), takeCalls())
    }

    @Test
    fun aTurnedPhoneStillAsks() {
        val restoration = StateRestorationTester(compose)
        pulls.show(PullsSamples.ready)
        restoration.setContent { ZerosTheme { pulls.Page() } }
        button("More ways to merge").performClick()
        text("Rebase and merge").performClick()
        restoration.emulateSavedInstanceStateRestore()
        text("Merge #412 into main?").assertIsDisplayed()
        text("Working rows use the run stream. This can’t be\u00A0undone.").assertIsDisplayed()
        assertEquals(emptyList<String>(), takeCalls())
        inDialog("Rebase and merge").performClick()
        assertEquals(listOf("merge Rebase head"), takeCalls())

        restoration.emulateSavedInstanceStateRestore()
        compose.onAllNodes(isDialog()).assertCountEquals(0)
    }

    @Test
    fun anOversizedMergeQuestionNeedsAFreshTapAfterRotation() {
        val restoration = StateRestorationTester(compose)
        val ways = PullsSamples.ready.merge as MergeOffer.Ways
        val revision = ways.revision.copy(baseBranch = HUGE_WORD)
        pulls.show(
            PullsSamples.ready.copy(title = HUGE_WORD, revision = revision, merge = ways.copy(revision = revision)),
        )
        restoration.setContent { ZerosTheme { pulls.Page() } }
        text("Merge").performClick()
        compose.onNode(isDialog()).assertIsDisplayed()

        restoration.emulateSavedInstanceStateRestore()
        compose.onAllNodes(isDialog()).assertCountEquals(0)
        assertEquals(emptyList<String>(), takeCalls())
        text("Merge").performClick()
        compose.onNode(isDialog()).assertIsDisplayed()
        assertEquals(emptyList<String>(), takeCalls())
    }

    @Test
    fun aTurnedPhoneStillShowsTheLog() {
        val restoration = StateRestorationTester(compose)
        pulls.show(PullsSamples.needsAttention)
        restoration.setContent { ZerosTheme { pulls.Page() } }
        compose.onNodeWithText("Checks").performClick()
        text("Simulator UI").performClick()
        text("Error: Process completed with exit code 65.").assertIsDisplayed()
        restoration.emulateSavedInstanceStateRestore()
        text("Error: Process completed with exit code 65.").assertIsDisplayed()
        assertEquals(listOf("log Simulator UI", "log Simulator UI"), takeCalls())

        compose.pressBack()
        restoration.emulateSavedInstanceStateRestore()
        isGone("Error: Process completed with exit code 65.")
    }

    // What is missing

    @Test
    fun checksThatTheTokenMayNotReadAreNamed() {
        fun missing(
            hasTrouble: Boolean,
            required: List<String>,
            vararg permissions: CheckPermission,
        ) = PullRequestChecks(
            listOf(PullsSamples.lint),
            MissingChecks(hasTrouble, required, permissions.map { ServerValue.Known(it) }),
        )

        fun assertSays(
            checks: PullRequestChecks,
            words: String,
        ) {
            pulls.show(PullsSamples.ready.copy(checks = checks))
            compose.waitForIdle()
            compose.onNodeWithText(words).assertIsDisplayed()
        }
        show(PullRequestPageState(PullsSamples.ready))
        val some = "Some checks may be missing. This GitHub token can’t read every check."
        text("Checks").performClick()
        assertSays(missing(hasTrouble = false, emptyList()), some)
        // Then it isn't said that all of them passed.
        text("Lint").assertIsDisplayed()
        compose.pressBack()
        text("Merge").assertIsEnabled()
        text("Checks").performClick()
        assertSays(
            missing(hasTrouble = true, listOf("Build"), CheckPermission.CommitStatuses),
            "A check hasn’t passed. This GitHub token can’t read every check. " +
                "Give it read access to Commit statuses to show more. Required but not shown: Build.",
        )
        assertSays(
            missing(hasTrouble = false, listOf("A", "B", "C"), CheckPermission.Actions),
            "$some Give it read access to Actions to show more. Required but not shown: A, B, C.",
        )
        assertSays(
            missing(hasTrouble = false, listOf("A", "B", "C", "D"), *CheckPermission.entries.toTypedArray())
                .copy(all = emptyList()),
            "$some Give it read access to Actions and Commit statuses to show more. " +
                "Required but not shown: A, B, and 2 more.",
        )
        isGone("0 of 0")
    }

    @Test
    fun aPageThatDoesntLoadCanBeTriedAgain() {
        show(PullRequestPageState(isLoading = true))
        button("Loading the pull request").assertIsDisplayed()
        for ((failure, words) in mapOf(
            PullRequestFailure.NotFound to "No pull request yet",
            PullRequestFailure.Missed to "Couldn’t load the pull request",
            PullRequestFailure.NoAccess to "Your GitHub account can’t open this repository",
            PullRequestFailure.NoConnection to "Connect GitHub again in Zeros on your Mac",
        )) {
            pulls.state = PullRequestPageState(failure = failure)
            compose.waitForIdle()
            text(words).assertIsDisplayed()
        }
        val read = CompletableDeferred<Unit>()
        pulls.onRefresh = { read.await() }
        text("Try again").performClick()
        assertEquals(listOf("refresh"), takeCalls())
        text("Try again").assertIsNotEnabled()
        read.complete(Unit)
        compose.waitForIdle()
        text("Try again").assertIsEnabled()
    }

    @Test
    fun whatIsKnownShowsBeforeTheRest() {
        show(PullRequestPageState(PullsSamples.known, isLoading = true))
        text("Working rows use the run stream").assertIsDisplayed()
        button("Loading the pull request").assertIsDisplayed()
        pulls.state = PullRequestPageState(PullsSamples.open.copy(checks = null))
        compose.waitForIdle()
        text("Couldn’t load everything").assertIsDisplayed()
        text("Activity").performClick()
        text("Maya").assertIsDisplayed()
        compose.pressBack()
        text("Try again").performClick()
        assertEquals(listOf("refresh"), takeCalls())
    }

    @Test
    fun oldDataSaysSoAndIsReadAgain() {
        show(PullRequestPageState(PullsSamples.open, failure = PullRequestFailure.Missed, isMissed = true))
        text("Checks").performClick()
        text("Unit tests").assertIsDisplayed()
        compose.pressBack()
        text("Not up to date").performClick()
        assertEquals(listOf("refresh"), takeCalls())
    }

    @Test
    fun aPullReadsEverythingAgain() {
        show(PullRequestPageState(PullsSamples.open))
        val read = CompletableDeferred<Unit>()
        pulls.onRefresh = { read.await() }
        compose.onNode(hasScrollToNodeAction()).performTouchInput { swipeDown() }
        assertEquals(listOf("refresh"), takeCalls())
        button("Refreshing").assertIsDisplayed()
        read.complete(Unit)
        compose.waitForIdle()
        compose.onAllNodesWithContentDescription("Refreshing").assertCountEquals(0)
    }

    @Test
    fun whoMayOnlyLookHasNothingToPress() {
        show(PullRequestPageState(PullsSamples.known, isViewOnly = true))
        text("Working rows use the run stream").assertIsDisplayed()
        text("Only people who can edit this workspace").assertIsDisplayed()
        isGone("Try again")
        compose.onNodeWithText("Merge").assertDoesNotExist()
        text("#412").assertHasClickAction()
    }

    @Test
    fun aPullRequestWithoutChecksAndReviewsHasNoEmptyParts() {
        show(PullRequestPageState(PullsSamples.pull(PullRequestStanding.Open, checks = emptyList())))
        text("Checks").performClick()
        text("No checks").assertIsDisplayed()
        compose.pressBack()
        isGone("Reviews")
        text("Files changed").assertIsDisplayed()
    }

    // Size

    @Test
    fun largeTextAndLongNamesStayReadable() {
        stage.fontScale = 2f
        compose.useTextSize(2f)
        val name = "Check the very long name of a build that nobody ever wanted to read on a phone (macOS, arm64)"
        val failed = PullsSamples.failed.copy(name = name)
        show(
            PullRequestPageState(
                PullsSamples
                    .pull(PullRequestStanding.NeedsAttention, listOf(failed))
                    .copy(title = "$name again", branch = "feature/$name", fix = PullsSamples.needsAttention.fix),
            ),
        )
        text("Fix checks").assertIsDisplayed().assertHeightIsAtLeast(40.dp)
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText("Checks"))
        text("Checks").performClick()
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasStateDescription("failed after 3m 12s"))
        compose
            .onNode(hasStateDescription("failed after 3m 12s"))
            .assertIsDisplayed()
            .assert(hasText(name))
            .performClick()
        text("Error: Process completed with exit code 65.").assertIsDisplayed()
        button("Open on GitHub").assertIsDisplayed()
    }

    @Test
    fun aHugeNameNeedsNoHugeMemory() {
        val check = PullsSamples.failed.copy(name = HUGE_WORD)
        val pull =
            PullsSamples.ready.copy(
                title = HUGE_WORD,
                repository = "withso/$HUGE_WORD",
                branch = HUGE_WORD,
                hasConflicts = true,
                checks = PullRequestChecks(listOf(check), MissingChecks(false, listOf(HUGE_WORD), emptyList())),
                reviews = listOf(PullRequestReview(HUGE_WORD, verdict = null)),
            )
        pulls.conflictingFiles = listOf(HUGE_WORD)
        show(PullRequestPageState(pull))
        // Some of them can't be on the screen together.
        for (shown in listOf(pull, pull.copy(title = null, branch = null))) {
            pulls.show(shown)
            compose.assertHugeWordIsBroken()
        }
        pulls.show(pull.copy(title = null, branch = null, hasConflicts = false, changedFiles = null))
        text("Checks").performClick()
        compose.assertHugeWordIsBroken()
        compose.pressBack()
        text("Activity").performClick()
        compose.assertHugeWordIsBroken()
        compose.pressBack()
        pulls.show(pull.copy(merge = MergeOffer.NoPermission))
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun aHugeLineOfALogNeedsNoHugeMemory() {
        pulls.onLog = { CheckLog.Lines(listOf(CheckLogLine(HUGE_WORD))) }
        show(PullRequestPageState(PullsSamples.needsAttention))
        compose.onNodeWithText("Checks").performClick()
        text("Simulator UI").performClick()
        compose.assertHugeWordIsBroken()
        compose.pressBack()

        val check = PullsSamples.failed.copy(name = "Other", reason = HUGE_WORD)
        pulls.show(PullsSamples.pull(PullRequestStanding.NeedsAttention, listOf(check)))
        compose.onNodeWithText("Checks").performClick()
        text("Other").performClick()
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun aQuestionAboutAHugeNameNeedsNoHugeMemory() {
        val ways = PullsSamples.ready.merge as MergeOffer.Ways
        val revision = PullsSamples.REVISION.copy(baseBranch = HUGE_WORD)
        show(PullRequestPageState(PullsSamples.ready.copy(title = HUGE_WORD, merge = ways.copy(revision = revision))))
        text("Merge").performClick()
        compose.onNode(isDialog()).assertIsDisplayed()
        compose.assertHugeWordIsBroken()
    }

    @Test
    fun everyButtonHasANameAndRoomForAFinger() {
        show(PullRequestPageState(PullsSamples.needsAttention))
        assertButtons(count = 7)
        compose.onNodeWithText("Checks").performClick()
        text("Simulator UI").performClick()
        assertButtons(count = 6)
        compose.pressBack()

        pulls.state = PullRequestPageState(PullsSamples.open.copy(checks = null))
        assertButtons(count = 7)

        pulls.show(PullsSamples.ready)
        assertButtons(count = 8)
        button("More ways to merge").performClick()
        text("Rebase and merge").performClick()
        // Those of the page and of the question over it.
        assertButtons(count = 10)
    }

    private fun assertButtons(count: Int) {
        compose.waitForIdle()
        val buttons = compose.onAllNodes(hasClickAction() and hasRole)
        buttons.assertCountEquals(count)
        for (button in buttons.fetchSemanticsNodes()) {
            val name =
                button.config.getOrNull(SemanticsProperties.Text)?.joinToString()
                    ?: button.config.getOrNull(SemanticsProperties.ContentDescription)?.joinToString()
            assertTrue("a button without a name", !name.isNullOrBlank())
            with(button.touchBoundsInRoot) {
                val least = with(compose.density) { 48.dp.toPx() } - 1
                // The two halves of the merge button share what lies between them.
                assertTrue("$name is $width by $height", height >= least && width >= least - 3)
            }
        }
    }

    private companion object {
        val hasRole = SemanticsMatcher.keyIsDefined(SemanticsProperties.Role)
    }
}
