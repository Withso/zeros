package build.zeros.core.changes

import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceRepository
import build.zeros.core.pulls.CheckOutcome
import build.zeros.core.pulls.PullRequestCheck
import build.zeros.core.pulls.PullRequestChecks
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullRequestStanding
import build.zeros.core.pulls.PullStatus
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ReviewSummaryTest {
    private val report = WorkspacePullRequest(null, 412, "open", null, null, branch = "next", baseBranch = "release")
    private val workspace = ChangesPhone(TestScope()).workspace.value.copy(repositories = null, github = report)
    private val merged =
        PullRequestDetails(
            412,
            workspace.repository,
            PullRequestStanding.Merged,
            null,
            null,
            "next",
            "release",
            changedFiles = 5,
            additions = 30,
        )

    private fun read(details: PullRequestDetails) = ReviewSnapshot(workspace.checkout, details)

    @Test
    fun onlyMatchingNewsCanFillAnUnknownStanding() {
        val current = workspace.copy(github = report.copy(state = "future"))
        for (old in listOf(
            null,
            merged.copy(number = 411),
            merged.copy(repository = "other/project"),
            merged.copy(branch = "old"),
            merged.copy(base = "main"),
            merged.copy(changedFiles = null, additions = null),
        )) {
            val summary = current.reviewSummary(workspace.repository, old?.let(::read), null)
            assertEquals(412, summary?.number)
            assertNull(summary?.status)
        }
        assertEquals(PullStatus.Merged, current.reviewSummary(workspace.repository, read(merged), null)?.status)
        assertNull(
            workspace.copy(github = report.copy(number = null)).reviewSummary(workspace.repository, read(merged), null),
        )
    }

    @Test
    fun aMoveOnTheSameBranchesDiscardsTheOldCheckoutsMerge() {
        val moved = workspace.copy(checkoutPath = "other")
        assertEquals(PullStatus.Open, moved.reviewSummary(workspace.repository, read(merged), null)?.status)
        val fresh = ReviewSnapshot(moved.checkout, merged)
        assertEquals(PullStatus.Merged, moved.reviewSummary(workspace.repository, fresh, null)?.status)
    }

    @Test
    fun mergeIsFinalAndOnlyNewWorkHasCounts() {
        for ((word, status) in mapOf(
            "draft" to PullStatus.Draft,
            "open" to PullStatus.Open,
            "ready" to PullStatus.Open,
            "closed" to PullStatus.Closed,
            "merged" to PullStatus.Merged,
            null to null,
        )) {
            val current = workspace.copy(github = report.copy(state = word))
            assertEquals(status, current.reviewSummary(workspace.repository, null, null)?.status)
            val summary = current.reviewSummary(workspace.repository, read(merged), null)
            assertEquals(PullStatus.Merged, summary?.status)
            assertNull(summary?.additions)
        }
        val current = workspace.copy(github = report.copy(state = "merged"))
        assertEquals(
            PullStatus.Merged,
            current
                .reviewSummary(
                    workspace.repository,
                    read(merged.copy(standing = PullRequestStanding.ReadyToMerge)),
                    null,
                )?.status,
        )
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun aPassiveComparisonNeverResetsAnExplicitTurnOrStartsAgainWhenClosed() =
        runTest {
            val phone = ChangesPhone(this)
            phone.change { copy(repositories = emptyList(), github = null) }
            val name = phone.workspace.value.repository
            phone.answer("git.diff", ChangesPhone.diff("Current.kt +12 -1"))
            val primary = phone.changes()
            val turn = TurnChanges("chat", "turn", ChangedFiles(listOf(ChangesPhone.file("Then.kt"))))
            primary.open(turn)
            runCurrent()
            val reader = primary.forRepository(name)
            assertNull(primary.cachedComparison(name)?.files)
            reader.open(repository = name)
            runCurrent()
            assertEquals(Comparison.ThisTurn, primary.state.value.comparison)
            assertEquals(listOf("Then.kt"), primary.state.value.names)
            val known = primary.cachedComparison(name)
            assertEquals(listOf("Current.kt"), known?.names)
            assertEquals(
                12,
                phone.workspace.value
                    .reviewSummary(name, null, known)
                    ?.additions,
            )
            reader.close()
            primary.close()
            runCurrent()
            val before = phone.asked.toList()
            reader.changed()
            advanceTimeBy(10_000)
            runCurrent()
            assertEquals(before, phone.asked)
            assertEquals(listOf("Current.kt"), primary.cachedComparison(name)?.names)
            phone.change { copy(checkoutPath = "moved") }
            assertNull(phone.workspace.value.reviewSummary(name, null, known))
            assertEquals(listOf("Then.kt"), primary.state.value.names)
        }

    @Test
    fun secondaryCheckoutDoesNotInheritThePrimaryReportOrPath() {
        val other = WorkspaceRepository("team/other", report.copy(branch = "topic"), checkoutPath = "tools")
        val current = workspace.copy(repositories = listOf(WorkspaceRepository(workspace.repository, report), other))
        assertEquals(Checkout("team/other", "tools", "topic", "release"), current.reviewCheckout("team/other"))
        assertEquals(
            workspace.checkout,
            workspace.copy(repositories = emptyList()).reviewCheckout(workspace.repository),
        )
    }

    @Test
    fun aFailingAutomaticMergeAndAClosedReviewBothPrecedeReady() {
        val failed = PullRequestChecks(listOf(PullRequestCheck("Build", CheckOutcome.Failed)))

        fun summary(state: PullRequestStanding, automatic: Boolean = false) =
            checkNotNull(
                workspace.reviewSummary(
                    workspace.repository,
                    read(merged.copy(standing = state, checks = failed.takeIf { automatic }, autoMerge = automatic)),
                    null,
                ),
            )

        val automatic = summary(PullRequestStanding.NeedsAttention, true)
        val closed = summary(PullRequestStanding.Closed)
        val ready = summary(PullRequestStanding.ReadyToMerge)
        assertEquals(PullStatus.Automatic, automatic.status)
        assertTrue(automatic.priority < closed.priority)
        assertTrue(closed.priority < ready.priority)
    }

    @Test
    fun mostUrgentCheckoutWinsRegardlessOfOrder() {
        val other = "team/other"
        val current =
            workspace.copy(
                repositories =
                    listOf(
                        WorkspaceRepository(other, report.copy(state = "draft")),
                        WorkspaceRepository(workspace.repository, report),
                    ),
            )
        val ready = merged.copy(standing = PullRequestStanding.ReadyToMerge)
        val summaries =
            listOfNotNull(
                current.reviewSummary(other, read(ready), null),
                current.reviewSummary(workspace.repository, read(ready), null),
            )
        assertEquals(PullStatus.Draft, summaries.first().status)
        assertEquals(PullStatus.Ready, summaries.minBy { it.priority }.status)
        assertNull(current.reviewSummary("unknown/team", read(ready), null))
    }
}
