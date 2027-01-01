package build.zeros.core.pulls

import build.zeros.core.FakeSavedReads
import build.zeros.core.Placement
import build.zeros.core.changes.Checkout
import build.zeros.core.pulls.FakeGithub.Companion.NEW_HEAD
import build.zeros.core.pulls.FakeGithub.Companion.check
import build.zeros.core.pulls.FakeGithub.Companion.checks
import build.zeros.core.pulls.FakeGithub.Companion.partial
import build.zeros.core.pulls.FakeGithub.Companion.pull
import build.zeros.core.pulls.FakeGithub.Companion.review
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import java.time.Duration
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
class PullRequestPageTest {
    private val github = FakeGithub()

    private val place = PullRequestPlace(FakeGithub.WORKSPACE, "withso/zeros", known = FakeGithub.known)
    private val checkout = Checkout(place.repository, "src", "run-stream", "main")

    @Test
    fun aVisibleSummaryChecksEveryHalfMinuteUntilChecksArePartialOrFinished() =
        runTest {
            val page = github.page(backgroundScope)
            github.checks = checks(check("tests", null))
            val summary = mapOf("gh.prGet" to 2, "gh.prChecks" to 1)
            val visible = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(summary, github.news())
            repeat(6) {
                assertEquals(nothing, wait(29.seconds))
                assertEquals(summary, wait(1.seconds))
            }
            github.checks = checks(check("tests", null), fields = partial())
            assertEquals(summary, wait(30.seconds))
            assertEquals(nothing, wait(59.seconds))
            github.checks = checks(check("tests"))
            assertEquals(summary, wait(1.seconds))
            assertEquals(PullStatus.Ready, checkNotNull(page.summary.value).details.status)
            assertEquals(nothing, wait(59.seconds))
            assertEquals(summary, wait(1.seconds))
            visible.cancel()
            assertEquals(nothing, wait(3.minutes))
        }

    @Test
    fun aBackgroundedPopupDoesNotStartMoreQueriesAfterTheHeadArrives() =
        runTest {
            val page = github.page(backgroundScope)
            val head = CompletableDeferred<Unit>()
            github.holds["gh.prGet"] = head
            val screen = open(page)
            assertEquals(firstReads - "gh.prChecks" - "gh.prCommits", github.news())
            screen.cancel()
            head.complete(Unit)
            assertEquals(nothing, wait(3.minutes))
            open(page)
            assertEquals(everything, github.news())
        }

    @Test
    fun aHiddenSummaryCannotPublishChecksOrChangeTheReview() =
        runTest {
            val page = github.page(backgroundScope)
            val late = CompletableDeferred<Unit>()
            github.holds["gh.prChecks"] = late
            val reading = launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(listOf("gh.prGet", "gh.prChecks"), github.asked)
            reading.cancel()
            github.pull = pull(""""state":"draft"""")
            late.complete(Unit)
            runCurrent()
            assertNull(page.summary.value)
            page.refresh()
            assertEquals(
                PullStatus.Draft,
                page.summary.value
                    ?.details
                    ?.status,
            )
            assertEquals(PullStatus.Draft, page.pull.status)
            github.news()
            github.pull = pull()
            val moved = checkout.copy(path = "new")
            val resumed = launch { page.followSummary(place, moved) }
            runCurrent()
            assertEquals(moved, page.summary.value?.checkout)
            assertEquals(PullStatus.Draft, page.pull.status)
            resumed.cancel()
            advanceTimeBy(5.minutes)
            assertEquals(listOf("gh.prGet", "gh.prChecks", "gh.prGet"), github.asked)
        }

    @Test
    fun aPushDuringChecksRechecksOnlyTheNewHead() =
        runTest {
            val page = github.page(backgroundScope)
            val first = CompletableDeferred<Unit>()
            github.holds["gh.prChecks"] = first
            val session = launch { page.followSummary(place, checkout) }
            runCurrent()
            assertNull(page.summary.value)
            github.pull = pull(""""headSha":"$NEW_HEAD","mergeableState":"blocked","isMergeable":false""")
            github.checks = checks(check("Tests", "failure"), failed = 1)
            first.complete(Unit)
            runCurrent()
            assertEquals(
                NEW_HEAD,
                page.summary.value
                    ?.details
                    ?.revision
                    ?.head,
            )
            assertEquals(
                PullStatus.Failed,
                page.summary.value
                    ?.details
                    ?.status,
            )
            assertEquals(listOf("gh.prGet", "gh.prChecks", "gh.prGet", "gh.prChecks", "gh.prGet"), github.asked)
            session.cancel()
        }

    @Test
    fun successivePushesCannotSpinOrAttributeChecksToAnotherHead() =
        runTest {
            val page = github.page(backgroundScope)
            val first = CompletableDeferred<Unit>()
            val second = CompletableDeferred<Unit>()
            github.holds["gh.prChecks"] = first
            val session = launch { page.followSummary(place, checkout) }
            runCurrent()
            github.pull = pull(""""headSha":"$NEW_HEAD"""")
            github.holds["gh.prChecks"] = second
            first.complete(Unit)
            runCurrent()
            github.pull = pull()
            second.complete(Unit)
            runCurrent()
            assertNull(page.summary.value)
            assertEquals(5, github.asked.size)
            session.cancel()
        }

    @Test
    fun noPassiveRequestsForViewersOrUnrelatedRepositories() =
        runTest {
            github.page(backgroundScope, isViewOnly = true).followSummary(place, checkout)
            val page = github.page(backgroundScope)
            page.followSummary(place.copy(workspace = place.workspace.copy(placement = Placement.Local)), checkout)
            page.followSummary(place.copy(workspace = place.workspace.copy(organizationId = "other")), checkout)
            page.followSummary(place.copy(repository = "someone/else"), checkout)
            page.followSummary(place.copy(known = null), checkout)
            assertTrue(github.asked.isEmpty())
            val mismatch = backgroundScope.launch { page.followSummary(place, checkout.copy(baseBranch = "release")) }
            runCurrent()
            assertTrue(mismatch.isCompleted)
            assertNull(page.summary.value)
            assertEquals(listOf("gh.prGet"), github.asked)
        }

    @Test
    fun aRefusedRepositoryClearsOnlyThePassiveReadAtEveryBoundary() =
        runTest {
            val refusals =
                listOf(
                    404 to "not_found",
                    409 to "github_pr_identity_changed",
                    409 to "github_authorization_changed",
                )
            for ((status, code) in refusals) {
                for (boundary in 1..3) {
                    val server = FakeGithub()
                    val page = server.page(backgroundScope)
                    val original = page.state.value
                    val visible = backgroundScope.launch { page.followSummary(place, checkout) }
                    runCurrent()
                    assertEquals(
                        PullStatus.Ready,
                        page.summary.value
                            ?.details
                            ?.status,
                    )
                    visible.cancel()
                    runCurrent()
                    server.news()
                    val wait = CompletableDeferred<Unit>()
                    if (boundary == 3) server.holds["gh.prChecks"] = wait
                    if (boundary < 3) server.refuse(if (boundary == 1) "gh.prGet" else "gh.prChecks", status, code)
                    val resumed = backgroundScope.launch { page.followSummary(place, checkout) }
                    runCurrent()
                    if (boundary == 3) {
                        server.refuse("gh.prGet", status, code)
                        wait.complete(Unit)
                        runCurrent()
                    }
                    assertEquals(boundary, server.asked.size)
                    assertNull(page.summary.value)
                    assertTrue(resumed.isCompleted)
                    assertEquals(original, page.state.value)
                }
            }
        }

    @Test
    fun aDraftOnTheSameHeadSupersedesReadyEvenIfChecksAreOffline() =
        runTest {
            val page = github.page(backgroundScope)
            val visible = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(
                PullStatus.Ready,
                page.summary.value
                    ?.details
                    ?.status,
            )
            visible.cancel()
            github.pull = pull(""""state":"draft"""")
            github.refuse("gh.prChecks", null)
            backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(
                PullStatus.Draft,
                page.summary.value
                    ?.details
                    ?.status,
            )
        }

    @Test
    fun aNewHeadRetiresThePreviousVerdictBeforeChecksReturn() =
        runTest {
            val page = github.page(backgroundScope)
            val visible = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(
                PullStatus.Ready,
                page.summary.value
                    ?.details
                    ?.status,
            )
            visible.cancel()
            val wait = CompletableDeferred<Unit>()
            github.pull = pull(""""headSha":"$NEW_HEAD"""")
            github.holds["gh.prChecks"] = wait
            val resumed = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            assertNull(page.summary.value)
            github.refuse("gh.prGet", null)
            wait.complete(Unit)
            runCurrent()
            assertNull(page.summary.value)
            assertTrue(resumed.isActive)
        }

    @Test
    fun aMissedCheckIsNotAWorkspaceRemoval() =
        runTest {
            val page = github.page(backgroundScope)
            val visible = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            val snapshot = checkNotNull(page.summary.value)
            visible.cancel()
            github.refuse("gh.prChecks", 404, "github_check_unavailable")
            val resumed = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(snapshot, page.summary.value)
            assertTrue(resumed.isActive)
        }

    @Test
    fun aConfirmedReadySurvivesAnOfflineRefreshButNotAnAccessRefusal() =
        runTest {
            github.pull = pull(""""state":"draft"""")
            val page = github.page(backgroundScope)
            val session = launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(
                PullStatus.Draft,
                page.summary.value
                    ?.details
                    ?.status,
            )
            session.cancel()
            page.refresh()
            page.markReady(checkNotNull(page.pull.revision))
            runCurrent()
            page.close()
            github.refuse("gh.prGet", null)
            page.refresh()
            assertEquals(
                PullStatus.Ready,
                page.summary.value
                    ?.details
                    ?.status,
            )
            for (reason in listOf("github_cloud_access_denied", "github_connection_required")) {
                page.refresh()
                assertEquals(
                    PullStatus.Ready,
                    page.summary.value
                        ?.details
                        ?.status,
                )
                github.refuse("gh.prGet", 403, reason)
                page.refresh()
                assertNull(page.summary.value)
            }
        }

    @Test
    fun aMergeInTheOpenPageSupersedesTheSleepingSession() =
        runTest {
            val page = github.page(backgroundScope)
            val session = launch { page.followSummary(place, checkout) }
            runCurrent()
            session.cancel()
            page.refresh()
            page.merge(MergeMethod.Squash, page.saw())
            page.close()
            runCurrent()
            assertEquals(
                PullStatus.Merged,
                page.summary.value
                    ?.details
                    ?.status,
            )
            github.isOnline = false
            page.refresh()
            assertEquals(
                PullStatus.Merged,
                page.summary.value
                    ?.details
                    ?.status,
            )
        }

    private val firstReads =
        mapOf(
            "gh.prCommits" to 1,
            "gh.prGet" to 1,
            "gh.prChecks" to 1,
            "gh.prReviews" to 1,
            "gh.prInlineReview" to 1,
        )

    private val everything = firstReads + ("gh.prGet" to 2)

    @Test
    fun readyUsesTheDisplayedRevisionOnce() =
        runTest {
            github.pull = pull(""""state":"draft","body":"Details"""")
            github.commits = """[{"abbreviatedSha":"abcdefg","message":"Add tests","date":123}]"""
            val page = github.page(backgroundScope)
            page.refresh()
            assertEquals("Details", page.pull.description)
            assertEquals(
                "Add tests",
                page.pull.commits
                    ?.single()
                    ?.message,
            )
            val draft = checkNotNull(page.pull.revision)
            repeat(2) { page.markReady(draft) }
            runCurrent()
            assertEquals(1, github.asked.count { it == "gh.prMarkReady" })
            assertFalse(page.pull.canMarkReady)
            assertFalse(page.state.value.readyFailed)
        }

    @Test
    fun anotherHeadCannotBeMarkedReady() =
        runTest {
            github.pull = pull(""""state":"draft"""")
            val page = github.page(backgroundScope)
            page.refresh()
            github.pull = pull(""""state":"draft","headSha":"$NEW_HEAD"""")
            page.markReady(checkNotNull(page.pull.revision))
            runCurrent()
            assertTrue(page.state.value.readyFailed)
            assertEquals(NEW_HEAD, page.pull.revision?.head)
            assertTrue(page.pull.canMarkReady)
        }

    @Test
    fun queuedAndBlockedReviewsKeepTheirDetails() =
        runTest {
            github.pull = pull(""""mergeQueue":{"position":3}""")
            val page = github.page(backgroundScope)
            page.refresh()
            assertEquals(PullStatus.Queued, page.pull.status)
            assertEquals(3, page.pull.queuePosition)
            github.pull = pull(""""mergeableState":"blocked","reviewDecision":"changes_requested"""")
            page.refresh()
            assertEquals(PullStatus.Blocked, page.pull.status)
            assertEquals("changes_requested", page.pull.reviewDecision)
            assertNull(page.pull.queuePosition)
        }

    @Test
    fun optionalFailureStaysVisibleAndDoesNotDemoteAReadyReview() =
        runTest {
            github.pull = pull(""""mergeableState":"unstable"""")
            github.checks = checks(check("Preview", "failure", fields = ""","required":false"""), failed = 1)
            val page = github.page(backgroundScope)
            page.refresh()
            assertEquals(PullStatus.Ready, page.pull.status)
            assertTrue(assertNotNull(page.pull.checks).all.single().isOptional)
            assertNull(page.pull.fix)
            assertTrue(PullStatus.Failed.priority < page.pull.status.priority)
            assertTrue(page.pull.status.priority < PullStatus.Open.priority)
            assertTrue(PullStatus.Open.priority < PullStatus.Merged.priority)
        }

    @Test
    fun optionalFailureRemainsVisibleWhileRequiredChecksRun() =
        runTest {
            github.checks =
                checks(
                    check("Preview", "failure", fields = ""","required":false"""),
                    check("Tests", null, fields = ""","required":true"""),
                    failed = 1,
                    pending = 1,
                )
            val page = github.page(backgroundScope)
            page.refresh()
            assertEquals(PullStatus.Failed, page.pull.status)
            assertTrue(assertNotNull(page.pull.checks).all.first { it.name == "Preview" }.isOptional)
        }

    @Test
    fun losingAccessRefusesAnEarlierReadyTap() =
        runTest {
            github.pull = pull(""""state":"draft"""")
            val page = github.page(backgroundScope)
            page.refresh()
            val seen = assertNotNull(page.pull.revision)
            github.refuse("gh.prChecks", 403, "github_cloud_access_denied")
            page.refresh()
            assertEquals(PullRequestFailure.NoAccess, page.state.value.failure)
            page.markReady(seen)
            runCurrent()
            assertFalse("gh.prMarkReady" in github.asked)
        }

    @Test
    fun anotherBranchAtTheSameCommitCannotUseTheEarlierReadyTap() =
        runTest {
            github.pull = pull(""""state":"draft"""")
            val page = github.page(backgroundScope)
            page.refresh()
            val draft = assertNotNull(page.pull.revision)
            github.pull = pull(""""state":"draft","headBranch":"renamed"""")
            page.refresh()
            page.markReady(draft)
            runCurrent()
            assertFalse("gh.prMarkReady" in github.asked)
        }

    @Test
    fun queuedReviewRefusesConfirmationEvenWithTheSameHead() =
        runTest {
            val page = github.page(backgroundScope)
            page.refresh()
            val seen = assertNotNull(page.pull.revision)
            github.pull = pull(""""mergeQueue":{"position":1}""")
            page.refresh()
            assertEquals(PullStatus.Queued, page.pull.status)
            page.merge(MergeMethod.Squash, seen)
            runCurrent()
            assertFalse("gh.prMerge" in github.asked)
        }

    @Test
    fun readyReceiptSurvivesAFailedRead() =
        runTest {
            github.pull = pull(""""state":"draft"""")
            val page = github.page(backgroundScope)
            page.refresh()
            github.refuse("gh.prGet", null)
            page.markReady(assertNotNull(page.pull.revision))
            runCurrent()
            assertEquals(1, github.asked.count { it == "gh.prMarkReady" })
            assertFalse(page.pull.canMarkReady)
            assertFalse(page.pull.standing == PullRequestStanding.Draft)
            assertTrue(page.state.value.isMissed)
            assertFalse(page.state.value.readyFailed)
        }

    @Test
    fun readyReceiptWithDraftMergeabilityClearsTheDraft() = confirmedReady("draft")

    @Test
    fun readyReceiptWithUnknownMergeabilityClearsTheDraft() = confirmedReady("unknown")

    private fun confirmedReady(mergeability: String) =
        runTest {
            github.pull = pull(""""state":"draft","mergeableState":"$mergeability"""")
            github.checks = checks(check("Build"))
            val page = github.page(backgroundScope)
            page.refresh()
            assertEquals(PullRequestStanding.Draft, page.pull.standing)
            assertTrue(assertNotNull(page.pull.checks).areAllPassed)
            github.refuse("gh.prGet", null)
            page.markReady(assertNotNull(page.pull.revision))
            runCurrent()
            assertEquals(1, github.asked.count { it == "gh.prMarkReady" })
            assertEquals(PullRequestStanding.Open, page.pull.standing)
            assertFalse(page.pull.canMarkReady)
            assertFalse(page.state.value.readyFailed)
            assertTrue(page.state.value.isMissed)
        }

    @Test
    fun aPushBetweenTheHeadAndChecksCannotPublishUnderTheEarlierHead() =
        runTest {
            val first = CompletableDeferred<Unit>()
            github.holds["gh.prGet"] = first
            val page = github.page(backgroundScope)
            val read = launch { page.refresh() }
            runCurrent()
            github.pull = pull(""""headSha":"$NEW_HEAD"""")
            github.checks = checks(check("New job"))
            github.commits = """[{"abbreviatedSha":"abcdefg","message":"New work","date":123}]"""
            first.complete(Unit)
            read.join()
            assertEquals(NEW_HEAD, page.pull.revision?.head)
            assertNull(page.pull.checks)
            assertNull(page.pull.commits)
            assertTrue(page.state.value.isMissed)
            assertEquals(2, github.asked.count { it == "gh.prGet" })
            page.refresh()
            assertEquals(
                "New job",
                page.pull.checks
                    ?.all
                    ?.single()
                    ?.name,
            )
            assertEquals(
                "New work",
                page.pull.commits
                    ?.single()
                    ?.message,
            )
        }

    @Test
    fun pollingChecksAlsoVerifiesTheCurrentHead() =
        runTest {
            github.checks = checks(check("First", null))
            val page = github.page(backgroundScope)
            open(page)
            github.news()
            github.pull = pull(""""headSha":"$NEW_HEAD"""")
            github.checks = checks(check("Next", null))
            val calls = wait(12.seconds)
            assertEquals(NEW_HEAD, page.pull.revision?.head)
            assertNull(page.pull.checks)
            assertTrue(page.state.value.isMissed)
            assertEquals(mapOf("gh.prChecks" to 1, "gh.prGet" to 1), calls)
        }

    @Test
    fun mergeOfAnEarlierCheckoutDoesNotPublishIntoTheReplacement() =
        runTest {
            val page = ready()
            github.oldAuthority += "gh.prMerge"
            github.refuse("gh.prSync", null)
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(1, github.merges)
            assertNull(page.state.value.pull)
            assertNull(page.state.value.mergeFailure)
        }

    @Test
    fun checksFromAnotherConnectionCannotMakeAnOffer() =
        runTest {
            val page = github.page(backgroundScope)
            github.replacedConnection += "gh.prChecks"
            page.refresh()
            assertNull(page.pull.checks)
            assertTrue(page.state.value.isMissed)
            assertNull(page.pull.merge)
        }

    @Test
    fun aPendingInlineReadCannotRaceReady() =
        runTest {
            github.pull = pull(""""state":"draft"""")
            val page = github.page(backgroundScope)
            val held = CompletableDeferred<Unit>()
            github.holds["gh.prInlineReview"] = held
            open(page)
            val seen = assertNotNull(page.pull.revision)
            page.markReady(seen)
            runCurrent()
            assertFalse("gh.prMarkReady" in github.asked)
            held.complete(Unit)
            runCurrent()
        }

    private val onlyChecks = mapOf("gh.prChecks" to 1, "gh.prGet" to 1)
    private val nothing = emptyMap<String, Int>()

    private val PullRequestPage.pull get() = checkNotNull(state.value.pull)

    private fun TestScope.open(page: PullRequestPage) =
        backgroundScope.launch { page.stayCurrent() }.also { runCurrent() }

    private fun TestScope.wait(duration: kotlin.time.Duration): Map<String, Int> {
        advanceTimeBy(duration)
        runCurrent()
        return github.news()
    }

    @Test
    fun `it asks as the server wants it, with a minute of patience`() =
        runTest {
            val page = github.page(backgroundScope)
            page.refresh()
            assertEquals(
                setOf(
                    """{"op":"gh.prGet","params":{"prNumber":412}}""",
                    """{"op":"gh.prChecks","params":{"prNumber":412}}""",
                    """{"op":"gh.prInlineReview","params":{"prNumber":412}}""",
                    """{"op":"gh.prCommits","params":{"prNumber":412}}""",
                    """{"op":"gh.prReviews","params":{"prNumber":412}}""",
                ),
                github.bodies.map { it.toString() }.toSet(),
            )
            assertEquals(Duration.ofSeconds(60), github.patience)
            github.news()

            github.page(backgroundScope, known = null, isOneOfSeveral = true).refresh()
            assertEquals(
                """{"op":"gh.prSync","params":{},"repository":"withso/zeros"}""",
                github.bodies.first().toString(),
            )
            assertTrue(github.bodies.all { "repository" in it })
        }

    @Test
    fun `what the workspace knows is there before the first answer`() =
        runTest {
            val page = github.page(backgroundScope)
            assertEquals("Working rows", page.pull.title)
            assertEquals(PullRequestStanding.Open, page.pull.standing)
            assertNull(page.pull.checks)
            assertNull(page.pull.merge)
            assertTrue(page.state.value.isLoading)
            assertEquals(nothing, github.news())
        }

    @Test
    fun aChatReadsOnlyThePullUntilItFindsTheMerge() =
        runTest {
            val page = github.page(backgroundScope)
            page.refreshMerge()
            assertEquals(mapOf("gh.prGet" to 1), github.news())
            assertEquals(PullRequestStanding.Open, page.pull.standing)
            github.pull = FakeGithub.pull(""""state":"merged","mergedAt":1234""")
            page.refreshMerge()
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            assertEquals(mapOf("gh.prGet" to 1), github.news())
            page.refreshMerge()
            assertEquals(nothing, github.news())
        }

    @Test
    fun `everything is read and shown`() =
        runTest {
            github.checks = checks(check("tests"), check("lint", seconds = 9))
            github.reviews = "[${review("maya", "approved", 1)}]"
            val page = github.page(backgroundScope)
            page.refresh()
            val state = page.state.value
            assertFalse(state.isLoading)
            assertFalse(state.isMissed)
            assertNull(state.failure)
            val pull = page.pull
            assertEquals("Working rows use the run stream", pull.title)
            assertEquals("https://github.com/withso/zeros/pull/412", pull.url)
            assertEquals("run-stream" to "main", pull.branch to pull.base)
            assertEquals(Triple(5, 149, 105), Triple(pull.changedFiles, pull.additions, pull.deletions))
            assertEquals(PullRequestStanding.ReadyToMerge, pull.standing)
            assertEquals(true, pull.checks?.areAllPassed)
            assertEquals(listOf("maya"), pull.reviews?.map { it.name })
            assertEquals(MergeMethod.Squash, (pull.merge as MergeOffer.Ways).usual)
            assertNull(pull.fix)
        }

    @Test
    fun `the pull request doesn't wait for its checks`() =
        runTest {
            github.holds["gh.prChecks"] = CompletableDeferred()
            val page = github.page(backgroundScope)
            open(page)
            assertEquals("Working rows use the run stream", page.pull.title)
            assertNull(page.pull.checks)
            assertEquals(PullRequestStanding.Open, page.pull.standing)
            assertTrue(page.state.value.isLoading)
            github.holds.getValue("gh.prChecks").complete(Unit)
            runCurrent()
            assertEquals(PullRequestStanding.ReadyToMerge, page.pull.standing)
        }

    @Test
    fun `it is read every minute while it is on screen, and never else`() =
        runTest {
            val page = github.page(backgroundScope)
            assertEquals(nothing, wait(10.minutes))
            val screen = open(page)
            assertEquals(everything, github.news())
            assertEquals(nothing, wait(59.seconds))
            assertEquals(everything, wait(1.seconds))
            assertEquals(everything, wait(60.seconds))
            screen.cancel()
            assertEquals(nothing, wait(10.minutes))
            open(page)
            assertEquals(everything, github.news())
        }

    @Test
    fun `checks are read every 12 seconds while one runs, and all once more when the last one ended`() =
        runTest {
            github.checks = checks(check("tests", null))
            val page = github.page(backgroundScope)
            open(page)
            github.news()
            assertEquals(nothing, wait(11.seconds))
            assertEquals(onlyChecks, wait(1.seconds))
            assertEquals(onlyChecks, wait(12.seconds))
            assertEquals(onlyChecks, wait(12.seconds))
            assertEquals(onlyChecks, wait(12.seconds))
            assertEquals(everything, wait(12.seconds))
            github.checks = checks(check("tests"))
            assertEquals(everything + ("gh.prChecks" to 2), wait(12.seconds))
            assertEquals(PullRequestStanding.ReadyToMerge, page.pull.standing)
            assertEquals(nothing, wait(59.seconds))
            assertEquals(everything, wait(1.seconds))
        }

    @Test
    fun `only the checks may come as a part of them, and then they are read less often`() =
        runTest {
            github.checks = checks(check("tests", null), fields = partial())
            val page = github.page(backgroundScope)
            open(page)
            val plain = "workspace-title-code-points"
            val features = github.features.filterKeys { it in everything }
            val asks =
                mapOf<String, String?>(
                    "gh.prGet" to plain,
                    "gh.prCommits" to plain,
                    "gh.prReviews" to plain,
                    "gh.prInlineReview" to plain,
                )
            assertEquals(asks + ("gh.prChecks" to "$plain, partial-checks-v1"), features)
            assertNotNull(page.pull.checks?.missing)
            github.news()
            assertEquals(nothing, wait(29.seconds))
            assertEquals(onlyChecks, wait(1.seconds))
            assertEquals(everything, wait(30.seconds))
        }

    @Test
    fun `a check that waits for a person is read like everything else`() =
        runTest {
            github.checks = checks(check("deploy", null, "waiting"))
            open(github.page(backgroundScope))
            github.news()
            assertEquals(nothing, wait(59.seconds))
        }

    @Test
    fun `while GitHub works it out, it is asked three times sooner and the last word stays`() =
        runTest {
            val page = github.page(backgroundScope)
            open(page)
            github.pull = pull(""""mergeableState":"unknown","isMergeable":null""")
            wait(60.seconds)
            assertEquals(PullRequestStanding.ReadyToMerge, page.pull.standing)
            assertEquals(everything, wait(5.seconds))
            assertEquals(everything, wait(10.seconds))
            assertEquals(everything, wait(20.seconds))
            assertEquals(nothing, wait(59.seconds))
            assertEquals(everything, wait(1.seconds))

            github.pull = pull(""""mergeableState":"unknown","isMergeable":null,"headSha":"$NEW_HEAD"""")
            wait(60.seconds)
            assertEquals(PullRequestStanding.Open, page.pull.standing)
            assertEquals(everything, wait(5.seconds))
        }

    @Test
    fun `what is over is read once`() =
        runTest {
            github.pull = pull(""""state":"merged","mergedAt":5""")
            val page = github.page(backgroundScope)
            open(page)
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            assertNull(page.pull.merge)
            assertNull(page.pull.fix)
            github.news()
            assertEquals(nothing, wait(60.minutes))
            page.refresh()
            assertEquals(everything, github.news())
        }

    @Test
    fun `without a connection everything stays and is tried again soon`() =
        runTest {
            val page = github.page(backgroundScope)
            open(page)
            val before = page.pull
            github.isOnline = false
            wait(60.seconds)
            assertEquals(before, page.pull)
            assertTrue(page.state.value.isMissed)
            assertEquals(PullRequestFailure.Missed, page.state.value.failure)
            assertEquals(nothing, wait(4.seconds))
            assertEquals(firstReads, wait(1.seconds))
            assertEquals(firstReads, wait(10.seconds))
            assertEquals(firstReads, wait(20.seconds))
            assertEquals(firstReads, wait(40.seconds))
            assertEquals(firstReads, wait(60.seconds))
            github.isOnline = true
            assertEquals(everything, wait(60.seconds))
            assertFalse(page.state.value.isMissed)
            assertNull(page.state.value.failure)
            assertEquals(nothing, wait(59.seconds))
        }

    @Test
    fun `a server in trouble is asked less and less`() =
        runTest {
            val page = github.page(backgroundScope)
            github.refuse("gh.prGet", 502, "github_unavailable", times = 5)
            open(page)
            github.news()
            assertEquals(PullRequestFailure.Missed, page.state.value.failure)
            assertEquals("Working rows", page.pull.title)
            for (minutes in listOf(1, 2, 4, 5)) {
                assertEquals(nothing, wait(minutes.minutes - 1.seconds))
                assertEquals(firstReads, wait(1.seconds))
            }
            wait(5.minutes)
            assertNull(page.state.value.failure)
        }

    @Test
    fun `checks alone can be missed, and are never called ready then`() =
        runTest {
            github.refuse("gh.prChecks", 502)
            val page = github.page(backgroundScope)
            page.refresh()
            assertNull(page.pull.checks)
            assertEquals(PullRequestStanding.Open, page.pull.standing)
            assertNull(page.state.value.failure)
            page.refresh()
            assertEquals(PullRequestStanding.ReadyToMerge, page.pull.standing)

            github.refuse("gh.prChecks", 502)
            page.refresh()
            assertNotNull(page.pull.checks)
            assertTrue(page.state.value.isMissed)
        }

    @Test
    fun `checks of older commits are gone with them`() =
        runTest {
            github.checks = checks(check("tests"))
            val page = github.page(backgroundScope)
            page.refresh()
            github.pull = pull(""""headSha":"$NEW_HEAD"""")
            github.refuse("gh.prChecks", 502)
            page.refresh()
            assertNull(page.pull.checks)
            assertEquals(PullRequestStanding.Open, page.pull.standing)
        }

    @Test
    fun `reasons are told apart`() =
        runTest {
            val reasons =
                mapOf(
                    "github_connection_required" to PullRequestFailure.NoConnection,
                    "github_sso_required" to PullRequestFailure.NoConnection,
                    "github_cloud_access_denied" to PullRequestFailure.NoAccess,
                    "github_repository_unavailable" to PullRequestFailure.NoAccess,
                    "something_new" to PullRequestFailure.Missed,
                )
            for ((code, failure) in reasons) {
                val page = github.page(backgroundScope)
                github.refuse("gh.prGet", 403, code)
                page.refresh()
                assertEquals(failure, page.state.value.failure, code)
            }
        }

    @Test
    fun `a branch without a pull request has nothing to show`() =
        runTest {
            github.pull = null
            val page = github.page(backgroundScope, known = null)
            page.refresh()
            assertEquals(PullRequestFailure.NotFound, page.state.value.failure)
            assertNull(page.state.value.pull)
            github.pull = pull()
            page.refresh()
            assertNull(page.state.value.failure)
            assertEquals(412, page.pull.number)
        }

    @Test
    fun `a branch with another pull request shows that one`() =
        runTest {
            val page = github.page(backgroundScope)
            page.refresh()
            github.pull = pull(""""number":500""")
            github.refuse("gh.prGet", 409, "github_pr_identity_changed")
            page.refresh()
            assertEquals(500, page.pull.number)
            assertNull(page.state.value.failure)

            github.pull = null
            page.refresh()
            assertEquals(PullRequestFailure.NotFound, page.state.value.failure)
            assertNull(page.state.value.pull)
        }

    @Test
    fun `checks and reviews of the next pull request don't stand below the last one`() =
        runTest {
            github.checks = checks(check("tests"))
            github.reviews = "[${review("maya", "approved", 1)}]"
            val page = github.page(backgroundScope)
            page.refresh()
            val before = page.pull

            github.pull = pull(""""number":500,"headSha":"$NEW_HEAD"""")
            github.checks = checks(check("tests", "failure"))
            github.reviews = "[${review("noor", "approved", 2)}]"
            github.refuse("gh.prGet", 409, "github_pr_identity_changed")
            github.refuse("gh.prGet", 502)
            page.refresh()
            assertEquals(before, page.pull)
            assertTrue(page.state.value.isMissed)

            page.refresh()
            assertEquals(500, page.pull.number)
            assertEquals(
                listOf(CheckOutcome.Failed),
                page.pull.checks
                    ?.all
                    ?.map { it.outcome },
            )
            assertEquals(listOf("noor"), page.pull.reviews?.map { it.name })
        }

    @Test
    fun `an answer about another pull request isn't taken`() =
        runTest {
            val page = github.page(backgroundScope)
            github.pull = pull(""""number":500""")
            page.refresh()
            assertEquals(412, page.pull.number)
            assertEquals(PullRequestFailure.Missed, page.state.value.failure)
        }

    @Test
    fun `a workspace that is gone takes its pull request along`() =
        runTest {
            val page = github.page(backgroundScope)
            page.refresh()
            github.refuse("gh.prGet", 404, "not_found")
            page.refresh()
            assertNull(page.state.value.pull)
            assertEquals(PullRequestFailure.Missed, page.state.value.failure)
        }

    @Test
    fun `who may only look asks nothing`() =
        runTest {
            val page = github.page(backgroundScope, isViewOnly = true)
            open(page)
            page.refresh()
            page.merge(MergeMethod.Squash, PullRequestRevision(412, "a", "main", "b", connection = null))
            assertEquals(nothing, wait(60.minutes))
            assertTrue(page.state.value.isViewOnly)
            assertFalse(page.state.value.isLoading)
            assertEquals("Working rows", page.pull.title)
        }

    @Test
    fun `who may only look from now on is told so by the server`() =
        runTest {
            val page = github.page(backgroundScope)
            for (op in everything.keys) github.refuse(op, 409, "workspace_read_only")
            open(page)
            assertTrue(page.state.value.isViewOnly)
            assertNull(page.state.value.failure)
            github.news()
            assertEquals(nothing, wait(60.minutes))
        }

    @Test
    fun `who may only look from now on is offered nothing any more`() =
        runTest {
            for (check in listOf(check("tests"), check("tests", "failure"))) {
                github.checks = checks(check)
                val page = github.page(backgroundScope)
                page.refresh()
                assertTrue(page.pull.merge != null || page.pull.fix != null)
                for (op in everything.keys) github.refuse(op, 409, "workspace_read_only")
                page.refresh()
                assertTrue(page.state.value.isViewOnly)
                assertNull(page.pull.merge)
                assertNull(page.pull.fix)
                assertNull(page.pull.checks)
                assertNull(page.pull.reviews)
                assertEquals("Working rows use the run stream", page.pull.title)
            }
        }

    @Test
    fun `who may only look when the merge begins is told so`() =
        runTest {
            val page = ready()
            github.refuse("gh.prGet", 409, "workspace_read_only", times = 2)
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(MergeFailure.NoPermission, page.state.value.mergeFailure)
            assertTrue(page.state.value.isViewOnly)
            assertNull(page.pull.merge)
        }

    @Test
    fun survivingCallersShareOneReplacementWhenTheRefreshOwnerStops() =
        runTest {
            for (survivors in 0..2) {
                github.pull = pull()
                val page = github.page(backgroundScope)
                val first = CompletableDeferred<Unit>()
                github.holds["gh.prChecks"] = first
                val earlier = launch { page.refresh() }
                runCurrent()
                val owner = launch { page.refresh() }
                val others = List(maxOf(1, survivors)) { launch { page.refresh() } }
                runCurrent()
                assertEquals(firstReads, github.news())

                val next = CompletableDeferred<Unit>()
                github.holds["gh.prChecks"] = next
                first.complete(Unit)
                runCurrent()
                assertTrue(earlier.isCompleted)
                assertEquals(everything, github.news())
                assertTrue(owner.isActive && others.all { it.isActive })

                github.pull = pull(""""headSha":"$NEW_HEAD"""")
                if (survivors == 0) others.single().cancel()
                owner.cancel()
                runCurrent()
                assertTrue(owner.isCancelled)
                if (survivors > 0) {
                    assertTrue(others.all { it.isActive })
                    assertEquals(firstReads, github.news())
                }
                next.complete(Unit)
                runCurrent()
                assertEquals(if (survivors == 0) nothing else mapOf("gh.prGet" to 1), github.news())
                assertTrue(others.all { it.isCompleted && it.isCancelled == (survivors == 0) })
                if (survivors > 0) assertEquals(NEW_HEAD, page.pull.revision?.head)
            }
        }

    @Test
    fun `reads never overlap and nobody gets an older one`() =
        runTest {
            val page = github.page(backgroundScope)
            github.holds["gh.prGet"] = CompletableDeferred()
            open(page)
            val pulls = List(3) { launch { page.refresh() } }
            runCurrent()
            // Checks and commit lists have no head of their own. Wait for this read's head first.
            assertEquals(firstReads - "gh.prChecks" - "gh.prCommits", github.news())
            github.holds.remove("gh.prGet")?.complete(Unit)
            pulls.forEach { it.join() }
            assertEquals(everything + mapOf("gh.prGet" to 3, "gh.prChecks" to 2, "gh.prCommits" to 2), github.news())
            assertEquals(nothing, wait(59.seconds))
        }

    @Test
    fun `a failed check opens its last lines`() =
        runTest {
            github.checks =
                checks(check("tests", "failure"), check("lint", "failure", fields = ""","rerunnable":false"""))
            github.log = """{"log":"one\ntwo\n","truncated":true}"""
            val page = github.page(backgroundScope)
            page.refresh()
            github.news()
            val (tests, lint) = checkNotNull(page.pull.checks).all
            assertEquals(
                CheckLog.Lines(listOf(CheckLogLine("one"), CheckLogLine("two")), truncated = true),
                page.log(tests),
            )
            assertEquals(
                """{"op":"gh.prCheckLog","params":{"prNumber":412,"checkRunId":1}}""",
                github.bodies.single().toString(),
            )
            github.replacedConnection += "gh.prCheckLog"
            assertEquals(CheckLog.Missed, page.log(tests))
            github.replacedConnection -= "gh.prCheckLog"
            val viewer = github.page(backgroundScope, isViewOnly = true)
            val requests = github.asked.size
            assertEquals(CheckLog.Missed, viewer.log(tests))
            assertEquals(requests, github.asked.size)
            github.log = """{"log":null,"truncated":true}"""
            assertEquals(CheckLog.TooLong, page.log(tests))
            github.refuse("gh.prCheckLog", 404, "github_check_unavailable")
            assertEquals(CheckLog.Missed, page.log(tests))
            assertEquals(CheckLog.Missed, page.log(lint))
            github.refuse("gh.prCheckLog", 403, "github_cloud_access_denied")
            assertEquals(CheckLog.Missed, page.log(tests))
            assertEquals(PullRequestFailure.NoAccess, page.state.value.failure)
            val denied = github.asked.size
            assertEquals(CheckLog.Missed, page.log(tests))
            assertEquals(denied, github.asked.size)
        }

    @Test
    fun `conflicts and failed checks are offered to the agent`() =
        runTest {
            github.pull = pull(""""mergeableState":"dirty"""")
            github.checks = checks(check("tests", "failure"), check("lint"))
            val page = github.page(backgroundScope)
            page.refresh()
            assertEquals(PullRequestStanding.NeedsAttention, page.pull.standing)
            assertTrue(page.pull.hasConflicts)
            val failed = checkNotNull(page.pull.checks).all.take(1)
            assertEquals(PullRequestFix(412, "run-stream", "main", hasConflicts = true, failed), page.pull.fix)
        }

    // Merging

    private fun PullRequestPage.saw() = (pull.merge as MergeOffer.Ways).revision

    private fun merges() = github.bodies.filter { "gh.prMerge" in it.toString() }

    private suspend fun TestScope.ready(saved: FakeSavedReads = FakeSavedReads()): PullRequestPage =
        github.page(backgroundScope, saved = saved).also {
            it.refresh()
            github.news()
        }

    @Test
    fun `it merges exactly what was seen`() =
        runTest {
            val page = ready()
            page.merge(MergeMethod.Squash, page.saw())
            assertTrue(page.state.value.isMerging)
            runCurrent()
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            assertNull(page.pull.merge)
            assertFalse(page.state.value.isMerging)
            assertNull(page.state.value.mergeFailure)
            assertEquals(1, github.merges)
            assertEquals(
                """{"prNumber":412,"headSha":"${FakeGithub.HEAD}","baseSha":"${FakeGithub.BASE}","method":"squash"}""",
                merges().single()["params"].toString(),
            )
            assertEquals("kept", (merges().single()["expected"] as JsonObject)["later"].toString().trim('"'))
        }

    @Test
    fun `new commits are shown instead of merged`() =
        runTest {
            val page = ready()
            val saw = page.saw()
            github.pull = pull(""""headSha":"$NEW_HEAD","title":"Now with more"""")
            page.merge(MergeMethod.Squash, saw)
            runCurrent()
            assertEquals(emptyList(), merges())
            assertEquals(MergeFailure.Changed, page.state.value.mergeFailure)
            assertEquals("Now with more", page.pull.title)
            assertFalse(page.state.value.isMerging)

            page.merge(MergeMethod.Squash, page.saw())
            assertNull(page.state.value.mergeFailure)
            runCurrent()
            assertEquals(1, github.merges)
        }

    @Test
    fun `another branch at the same commit is not merged into`() =
        runTest {
            val page = ready()
            val saw = page.saw()
            github.pull = pull(""""baseBranch":"release"""")
            page.merge(MergeMethod.Squash, saw)
            runCurrent()
            assertEquals(emptyList(), merges())
            assertEquals(MergeFailure.Changed, page.state.value.mergeFailure)
            assertEquals("release", page.pull.base)

            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(1, github.merges)
        }

    @Test
    fun `another pull request with the same commits is not merged instead`() =
        runTest {
            val page = ready()
            val saw = page.saw()
            github.pull = pull(""""number":500""")
            github.refuse("gh.prGet", 409, "github_pr_identity_changed")
            page.refresh()
            assertEquals(500, page.pull.number)
            page.merge(MergeMethod.Squash, saw)
            runCurrent()
            assertEquals(emptyList(), merges())
            assertEquals(MergeFailure.Changed, page.state.value.mergeFailure)
        }

    @Test
    fun `another GitHub account doesn't merge what the first one saw`() =
        runTest {
            val page = ready()
            github.connection = "connection-2"
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(emptyList(), merges())
            assertEquals(MergeFailure.OtherConnection, page.state.value.mergeFailure)
        }

    @Test
    fun `what the server refuses is said and read again`() =
        runTest {
            val reasons =
                mapOf(
                    "github_pr_changed" to MergeFailure.Changed,
                    "github_authorization_changed" to MergeFailure.OtherConnection,
                    "github_merge_blocked" to MergeFailure.Blocked,
                    "github_cloud_write_denied" to MergeFailure.NoPermission,
                    "github_connection_required" to MergeFailure.NoConnection,
                    "something_new" to MergeFailure.NotMerged,
                )
            for ((code, failure) in reasons) {
                val page = ready()
                github.refuse("gh.prMerge", 409, code)
                page.merge(MergeMethod.Squash, page.saw())
                runCurrent()
                assertEquals(failure, page.state.value.mergeFailure, code)
                assertEquals(1, merges().size)
                assertEquals("gh.prMerge", github.asked[1])
                assertTrue("gh.prGet" in github.asked.drop(2))
                assertFalse(page.state.value.isMerging)
            }
            assertEquals(0, github.merges)
        }

    @Test
    fun `a merge whose answer got lost is looked up and not done twice`() =
        runTest {
            val page = ready()
            github.lost += "gh.prMerge"
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            assertNull(page.state.value.mergeFailure)
            assertEquals(1, merges().size)
            assertEquals(1, github.merges)
        }

    @Test
    fun `a server that takes its time with a merge is looked at for half a minute`() =
        runTest {
            val page = ready()
            github.refuse("gh.prMerge", null)
            page.merge(MergeMethod.Squash, page.saw())
            wait(5.seconds)
            assertTrue(page.state.value.isMerging)
            page.merge(MergeMethod.Squash, page.saw())
            github.pull = pull(""""state":"merged","mergedAt":5""")
            wait(10.seconds)
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            assertNull(page.state.value.mergeFailure)
        }

    @Test
    fun `a merge that never reached the server can be tried again`() =
        runTest {
            val page = ready()
            github.refuse("gh.prMerge", null)
            page.merge(MergeMethod.Squash, page.saw())
            wait(40.seconds)
            assertEquals(MergeFailure.NotMerged, page.state.value.mergeFailure)
            assertFalse(page.state.value.isMerging)
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(1, github.merges)
        }

    @Test
    fun `nobody claims to know what became of a merge without a connection`() =
        runTest {
            val page = ready()
            github.refuse("gh.prGet", 502)
            // The look before the merge fails, so nothing is sent.
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(MergeFailure.NotMerged, page.state.value.mergeFailure)
            assertEquals(emptyList(), merges())

            val hold = CompletableDeferred<Unit>()
            github.holds["gh.prMerge"] = hold
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            github.isOnline = false
            hold.complete(Unit)
            wait(40.seconds)
            assertEquals(MergeFailure.Unknown, page.state.value.mergeFailure)

            // It was merged, and the next try finds that out before it sends anything.
            github.isOnline = true
            github.holds.clear()
            github.news()
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            assertNull(page.state.value.mergeFailure)
            assertEquals(emptyList(), merges())
            assertEquals(1, github.merges)
        }

    @Test
    fun `an early look that finds it open is not the last word`() =
        runTest {
            val page = ready()
            github.refuse("gh.prMerge", null)
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            github.isOnline = false
            wait(40.seconds)
            assertEquals(MergeFailure.Unknown, page.state.value.mergeFailure)
        }

    @Test
    fun `a merge that is found out later leaves no doubt behind`() =
        runTest {
            val page = github.page(backgroundScope)
            open(page)
            github.refuse("gh.prMerge", null)
            page.merge(MergeMethod.Squash, page.saw())
            wait(40.seconds)
            assertEquals(MergeFailure.NotMerged, page.state.value.mergeFailure)
            github.pull = pull(""""state":"merged","mergedAt":5""")
            wait(60.seconds)
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            assertNull(page.state.value.mergeFailure)
        }

    @Test
    fun `too many requests aren't a merge`() =
        runTest {
            val page = ready()
            github.refuse("gh.prMerge", 429)
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            assertEquals(MergeFailure.NotMerged, page.state.value.mergeFailure)
            assertFalse(page.state.value.isMerging)
        }

    @Test
    fun `two taps are one merge`() =
        runTest {
            val page = ready()
            val saw = page.saw()
            repeat(3) { page.merge(MergeMethod.Squash, saw) }
            runCurrent()
            repeat(3) { page.merge(MergeMethod.Squash, saw) }
            runCurrent()
            assertEquals(1, merges().size)
        }

    @Test
    fun `one that is opened twice is merged once, and both pages say so`() =
        runTest {
            val pages = List(2) { ready() }
            // Both look before either merges, so both find it open.
            val look = CompletableDeferred<Unit>()
            github.holds["gh.prGet"] = look
            for (page in pages) page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            github.holds.clear()
            look.complete(Unit)
            runCurrent()
            assertEquals(1, github.merges)
            for (page in pages) {
                assertEquals(PullRequestStanding.Merged, page.pull.standing)
                assertNull(page.state.value.mergeFailure)
                assertFalse(page.state.value.isMerging)
            }

            github.news()
            for (page in pages) {
                page.merge(
                    MergeMethod.Squash,
                    PullRequestRevision(412, FakeGithub.HEAD, "main", FakeGithub.BASE, "connection-1", "boot-1:1"),
                )
            }
            runCurrent()
            assertEquals(emptyList(), merges())
        }

    @Test
    fun aConfirmationDuringRevalidationCannotWriteUntilTheReadCompletes() =
        runTest {
            val page = ready()
            val saw = page.saw()
            val hold = CompletableDeferred<Unit>()
            github.holds["gh.prReviews"] = hold
            backgroundScope.launch { page.refresh() }
            runCurrent()
            page.merge(MergeMethod.Squash, saw)
            runCurrent()
            assertTrue(merges().isEmpty())
            github.holds.clear()
            hold.complete(Unit)
            runCurrent()
            page.merge(MergeMethod.Squash, saw)
            runCurrent()
            assertEquals(1, github.merges)
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
        }

    @Test
    fun `an answer from before the merge doesn't take it back`() =
        runTest {
            val page = ready()
            val saw = page.saw()
            val hold = CompletableDeferred<Unit>()
            // A refresh can race a write that already started while the offer was current.
            val receipt = CompletableDeferred<Unit>()
            github.holds["gh.prMerge"] = receipt
            page.merge(MergeMethod.Squash, saw)
            runCurrent()
            github.pull = pull()
            github.holds["gh.prReviews"] = hold
            backgroundScope.launch { page.refresh() }
            runCurrent()
            receipt.complete(Unit)
            runCurrent()
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
            github.holds.clear()
            hold.complete(Unit)
            runCurrent()
            assertEquals(PullRequestStanding.Merged, page.pull.standing)

            github.pull = pull()
            page.refresh()
            assertEquals(PullRequestStanding.Merged, page.pull.standing)
        }

    @Test
    fun `the way of the last merge is the next one's`() =
        runTest {
            val saved = FakeSavedReads()
            val page = ready(saved)
            page.merge(MergeMethod.Commit, page.saw())
            runCurrent()
            github.pull = pull()
            val next = ready(saved).pull.merge as MergeOffer.Ways
            assertEquals(MergeMethod.Commit, next.usual)
            assertEquals(listOf(MergeMethod.Squash), next.others)
        }

    @Test
    fun `a failure stays while the page is only out of sight, and goes when it is closed`() =
        runTest {
            val page = github.page(backgroundScope)
            val screen = open(page)
            github.refuse("gh.prMerge", 409, "github_merge_blocked")
            page.merge(MergeMethod.Squash, page.saw())
            runCurrent()
            screen.cancel()
            open(page)
            assertEquals(MergeFailure.Blocked, page.state.value.mergeFailure)
            page.close()
            assertNull(page.state.value.mergeFailure)
        }

    @Test
    fun `a merge goes on after the page is closed`() =
        runTest {
            val page = github.page(backgroundScope)
            val screen = open(page)
            page.merge(MergeMethod.Squash, page.saw())
            screen.cancel()
            page.close()
            runCurrent()
            assertNull(page.state.value.mergeFailure)
            assertEquals(1, github.merges)
        }
}
