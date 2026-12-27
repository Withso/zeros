package build.zeros.core.pulls

import build.zeros.core.Fixtures
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceRepository
import build.zeros.core.WorkspaceResponse
import build.zeros.core.pulls.FakeGithub.Companion.NOW
import build.zeros.core.pulls.FakeGithub.Companion.check
import build.zeros.core.pulls.FakeGithub.Companion.checks
import build.zeros.core.pulls.FakeGithub.Companion.partial
import build.zeros.core.pulls.FakeGithub.Companion.pull
import build.zeros.core.pulls.FakeGithub.Companion.review
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.Duration
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PullRequestDetailsTest {
    private fun read(
        checks: String,
        mergeable: String = "clean",
    ) = WireJson
        .decodeFromString<GithubChecks>(checks)
        .shown(WireJson.decodeFromJsonElement(pull(""""mergeableState":"$mergeable"""")))

    private fun one(check: String) = read(checks(check)).all.single()

    private fun read(
        reviews: List<String>,
        asked: List<String> = emptyList(),
    ) = reviews(
        WireJson.decodeFromJsonElement<GithubPull>(
            pull(""""requestedReviewers":[${asked.joinToString { """{"login":"$it","avatarUrl":null}""" }}]"""),
        ),
        WireJson.decodeFromString("[${reviews.joinToString()}]"),
    )

    private fun said(verdict: ReviewVerdict) = ServerValue.Known(verdict)

    @Test
    fun `every word of GitHub has its place`() {
        val outcomes =
            mapOf(
                CheckOutcome.Passed to listOf("success", "neutral", "skipped"),
                CheckOutcome.Waiting to listOf("action_required"),
                CheckOutcome.Failed to
                    listOf("failure", "cancelled", "timed_out", "startup_failure", "stale", "error"),
                CheckOutcome.Running to listOf("something_new"),
            )
        for ((outcome, conclusions) in outcomes) {
            for (conclusion in conclusions) assertEquals(outcome, one(check("a", conclusion)).outcome, conclusion)
        }
        for (status in listOf("queued", "in_progress", "requested", "pending", "completed", "something_new")) {
            assertEquals(CheckOutcome.Running, one(check("a", null, status)).outcome, status)
        }
        assertEquals(CheckOutcome.Waiting, one(check("a", null, "waiting")).outcome)
        assertEquals(CheckOutcome.Failed, one(check("a", null, "failure")).outcome)
    }

    @Test
    fun `what failed comes first and the rest keeps the server's order`() {
        val checks =
            read(
                checks(
                    check("tests", null),
                    check("lint"),
                    check("build", null),
                    check("secrets", "failure"),
                    check("deploy", null, "waiting"),
                    check("types"),
                    expected = "review",
                ),
            )
        assertEquals(
            listOf("secrets", "deploy", "lint", "types", "tests", "build", "review"),
            checks.all.map { it.name },
        )
        assertEquals(2, checks.passed)
        assertFalse(checks.areAllPassed)
    }

    @Test
    fun `all passed takes as long as the slowest`() {
        val checks =
            read(
                checks(check("tests", seconds = 48), check("build", seconds = 242), check("a", "skipped", seconds = 0)),
            )
        assertTrue(checks.areAllPassed)
        assertEquals(Duration.ofSeconds(242), checks.longest)
        assertFalse(read(checks()).areAllPassed)
        assertNull(read(checks()).longest)
        assertFalse(read(checks(check("tests"), expected = "lint")).areAllPassed)
    }

    @Test
    fun `checks that a token may not read are missing and never passed`() {
        val fields = partial(refused = listOf("statuses", "something_new"), unseen = listOf("review"))
        val checks = read(checks(check("tests"), fields = fields))
        assertFalse(checks.areAllPassed)
        assertEquals(listOf("tests"), checks.all.map { it.name })
        val permissions =
            listOf(ServerValue.Known(CheckPermission.CommitStatuses), ServerValue.Unknown("something_new"))
        assertEquals(MissingChecks(hasTrouble = false, listOf("review"), permissions), checks.missing)
        assertNull(read(checks(check("tests"))).missing)
    }

    /** The rows of the Mac's `review-model.test.ts` about `hasUnseenCheckTrouble`. */
    @Test
    fun `GitHub can say that a check hasn't passed which a token may not read`() {
        fun hasTrouble(
            mergeable: String,
            vararg all: String,
            fields: String = partial(),
        ) = read(checks(*all, fields = fields), mergeable).missing?.hasTrouble
        assertEquals(true, hasTrouble("unstable", check("tests")))
        assertEquals(true, hasTrouble("UNSTABLE"))
        assertEquals(false, hasTrouble("clean", check("tests")))
        assertEquals(false, hasTrouble("unstable", check("tests", "failure")))
        assertEquals(false, hasTrouble("unstable", check("tests", null)))
        assertEquals(false, hasTrouble("unstable", check("tests", null, "waiting")))
        assertNull(hasTrouble("unstable", check("tests"), fields = ""))
    }

    @Test
    fun `a running check counts up and never down`() {
        val running = one(check("a", null))
        assertEquals(Duration.ofSeconds(100), running.duration(NOW.plusSeconds(100)))
        assertEquals(Duration.ZERO, running.duration(NOW.minusSeconds(5)))
        assertEquals(Duration.ofSeconds(48), one(check("a")).duration(NOW.plusSeconds(100)))
        assertNull(PullRequestCheck("a", CheckOutcome.Expected).duration(NOW))
    }

    @Test
    fun `only a finished job of GitHub Actions has a log`() {
        assertTrue(one(check("a", "failure")).hasLog)
        assertFalse(one(check("a", null)).hasLog)
        assertFalse(one(check("a", "failure", fields = ""","rerunnable":false""")).hasLog)
        assertFalse(one(check("a", "failure", fields = ""","checkRunId":null""")).hasLog)
    }

    @Test
    fun `an address opens only in a browser`() {
        fun address(url: String) = one(check("a", fields = ""","detailsUrl":"$url"""")).url
        assertEquals("https://ci.example.com/1", address("https://ci.example.com/1"))
        assertNull(address("intent://settings#Intent;end"))
        assertNull(address("javascript:alert(1)"))
        assertNull(address(""))
    }

    @Test
    fun `each reviewer is there once, with what counts`() {
        val reviews =
            read(
                listOf(
                    review("maya", "changes_requested", 1),
                    review("sam", "approved", 2),
                    review("maya", "approved", 3),
                    review("maya", "commented", 4),
                    review("lee", "commented", 5),
                    review("arun", "commented", 6),
                    review("zoe", "commented", 7, kind = "comment"),
                    review("check[bot]", "something_new", 8),
                ),
                asked = listOf("kim", "sam"),
            )
        assertEquals(
            listOf(
                PullRequestReview("kim", null),
                PullRequestReview("check", ServerValue.Unknown("something_new")),
                PullRequestReview("lee", said(ReviewVerdict.Commented)),
                PullRequestReview("maya", said(ReviewVerdict.Approved)),
                PullRequestReview("sam", said(ReviewVerdict.Approved)),
            ),
            reviews,
        )
        assertEquals(emptyList(), read(emptyList()))
    }

    @Test
    fun `the last choice wins where the repository allows it`() {
        fun offer(
            fields: String,
            preferred: MergeMethod? = null,
        ): MergeOffer {
            val authority =
                WireJson.decodeFromString<GithubReply<GithubPull>>(
                    """{"authority":{},"result":${pull(fields)}}""",
                )
            return mergeOffer(authority, preferred)
        }

        fun ways(offer: MergeOffer) = (offer as MergeOffer.Ways).let { listOf(it.usual) + it.others }
        val all = MergeMethod.entries.toList()
        assertEquals(all, ways(offer(""""allowedMergeMethods":["merge","squash","rebase"]""")))
        assertEquals(all, ways(offer(""""allowedMergeMethods":null""")))
        assertEquals(
            listOf(MergeMethod.Commit, MergeMethod.Squash),
            ways(offer(""""allowedMergeMethods":["squash","merge","something_new"]""", MergeMethod.Commit)),
        )
        assertEquals(
            listOf(MergeMethod.Squash),
            ways(offer(""""allowedMergeMethods":["squash"]""", MergeMethod.Rebase)),
        )
        assertEquals(MergeOffer.NoMethod, offer(""""allowedMergeMethods":[]"""))
        assertEquals(MergeOffer.NoPermission, offer(""""allowedMergeMethods":[],"canMerge":false"""))
        assertTrue(offer(""""canMerge":null""") is MergeOffer.Ways)
    }

    @Test
    fun `a workspace names the pull request of the repository that is meant`() {
        val one = Fixtures.read<WorkspaceResponse>("workspace-detail-response").workspace
        val place = checkNotNull(one.pullRequestPlace())
        assertEquals(one.repository, place.repository)
        assertFalse(place.isOneOfSeveral)
        assertEquals(12, place.details()?.number)
        assertEquals(PullRequestStanding.Draft, place.details()?.standing)

        val second = FakeGithub.known.copy(number = 7, state = "merged")
        val several =
            one.copy(
                repositories = listOf(WorkspaceRepository("a/first", null), WorkspaceRepository("a/Second", second)),
            )
        assertEquals("a/first", several.pullRequestPlace()?.repository)
        assertNull(several.pullRequestPlace()?.details())
        assertEquals(PullRequestStanding.Merged, several.pullRequestPlace("A/second")?.details()?.standing)
        assertEquals(true, several.pullRequestPlace("a/second")?.isOneOfSeveral)
        assertNull(several.pullRequestPlace("a/third"))
    }

    @Test
    fun `a merge has a number and a time, and nothing else is one`() {
        fun merged(
            fields: String,
            standing: PullRequestStanding,
        ): MergedPullRequest? {
            val reply =
                WireJson.decodeFromString<GithubReply<GithubPull>>("""{"authority":{},"result":${pull(fields)}}""")
            return PullRequestPlace(FakeGithub.WORKSPACE, "withso/zeros")
                .details(reply, checks = null, reviews = null, standing, preferred = null, gap = null)
                .merged
        }

        val time = NOW.toEpochMilli()
        assertEquals(
            MergedPullRequest(412, NOW),
            merged(""""state":"merged","mergedAt":$time""", PullRequestStanding.Merged),
        )
        assertNull(merged(""""state":"merged"""", PullRequestStanding.Merged))
        assertNull(merged(""""mergedAt":$time""", PullRequestStanding.Closed))
        assertNull(merged("", PullRequestStanding.ReadyToMerge))
    }

    @Test
    fun `a workspace knows of a merge, but not when it was`() {
        val place =
            PullRequestPlace(FakeGithub.WORKSPACE, "withso/zeros", known = FakeGithub.known.copy(state = "merged"))
        val details = checkNotNull(place.details())
        assertEquals(PullRequestStanding.Merged, details.standing)
        assertNull(details.merged)
    }
}
