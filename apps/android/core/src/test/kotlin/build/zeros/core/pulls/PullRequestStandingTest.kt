package build.zeros.core.pulls

import build.zeros.core.WireJson
import build.zeros.core.pulls.FakeGithub.Companion.check
import build.zeros.core.pulls.FakeGithub.Companion.checks
import build.zeros.core.pulls.FakeGithub.Companion.partial
import build.zeros.core.pulls.FakeGithub.Companion.pull
import build.zeros.core.pulls.PullRequestStanding.Closed
import build.zeros.core.pulls.PullRequestStanding.Draft
import build.zeros.core.pulls.PullRequestStanding.Merged
import build.zeros.core.pulls.PullRequestStanding.NeedsAttention
import build.zeros.core.pulls.PullRequestStanding.Open
import build.zeros.core.pulls.PullRequestStanding.ReadyToMerge
import kotlinx.serialization.json.decodeFromJsonElement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** The tables of the Mac's `pr-status.test.ts`, as far as GitHub decides them. */
class PullRequestStandingTest {
    private fun standing(
        fields: String = "",
        checks: String? = checks(),
    ) = standing(
        WireJson.decodeFromJsonElement<GithubPull>(pull(fields)),
        checks?.let { WireJson.decodeFromString<GithubChecks>(it) },
    )

    private fun mergeable(state: String) = """"mergeableState":"$state""""

    private fun failing(required: Boolean?) =
        check("lint", "failure", fields = required?.let { ""","required":$it""" }.orEmpty())

    @Test
    fun onlyKnownOptionalChecksMayStillBeRunningOrWaiting() {
        for (status in listOf("pending", "waiting")) {
            val optional = check("build", null, status, fields = ""","required":false""")
            val unknown = check("build", null, status)
            assertEquals(ReadyToMerge, standing(checks = checks(optional)))
            assertEquals(Open, standing(checks = checks(unknown)))
            assertEquals(NeedsAttention, standing(checks = checks(unknown, failing(false))))
            assertEquals(Open, standing(mergeable("blocked"), checks(optional)))
            assertEquals(Open, standing(checks = checks(optional, expected = "lint")))
        }
    }

    @Test
    fun `merged and closed win over everything`() {
        val failed = checks(failing(true), failed = 1)
        assertEquals(Merged, standing(""""state":"merged","mergeableState":"dirty"""", failed))
        assertEquals(Merged, standing(""""mergedAt":5"""))
        assertEquals(Closed, standing(""""state":"closed"""", failed))
    }

    @Test
    fun `a draft stays one until GitHub agrees that it isn't`() {
        assertEquals(Draft, standing(""""state":"draft"""", checks(failing(true))))
        assertEquals(Draft, standing(mergeable("draft")))
        assertEquals(Draft, standing(mergeable("DRAFT")))
    }

    @Test
    fun `GitHub merges what waits in its queue or by itself`() {
        assertEquals(Open, standing(""""mergeQueue":{"position":2}"""))
        assertEquals(Open, standing(""""autoMerge":{"method":"squash","enabledAt":1}""", checks(failing(true))))
    }

    @Test
    fun `ready means that nothing is open any more`() {
        assertEquals(ReadyToMerge, standing())
        assertEquals(ReadyToMerge, standing(mergeable("has_hooks"), checks(check("build"))))
        assertEquals(ReadyToMerge, standing(""""isMergeable":null"""))
        assertNull(standing(""""isMergeable":false"""))
        assertEquals(Open, standing(checks = checks(check("build", null))))
        assertEquals(Open, standing(checks = checks(check("build", null, "waiting"))))
        assertEquals(Open, standing(checks = checks(check("build"), expected = "lint")))
        assertEquals(Open, standing(mergeable("unstable"), checks(check("build"), expected = "lint")))
    }

    /** From the Mac's table: GitHub's own word decides where a token may not read every check. */
    @Test
    fun `missing checks don't stop what GitHub would merge`() {
        val none = checks(fields = partial())
        assertEquals(ReadyToMerge, standing(checks = none))
        assertEquals(ReadyToMerge, standing(mergeable("unstable"), checks(check("build"), fields = partial())))
        assertEquals(Open, standing(mergeable("blocked"), none))
        assertEquals(NeedsAttention, standing(mergeable("unstable"), checks(failing(true), fields = partial())))
    }

    @Test
    fun `without the checks nothing is called ready`() {
        assertNull(standing(checks = null))
        assertNull(standing(mergeable("unstable"), checks = null))
        assertEquals(NeedsAttention, standing(mergeable("dirty"), checks = null))
    }

    @Test
    fun `a failure stops the merge only where the branch requires the check`() {
        for (state in listOf("clean", "unstable")) {
            assertEquals(ReadyToMerge, standing(mergeable(state), checks(check("build"), failing(false))))
            assertEquals(NeedsAttention, standing(mergeable(state), checks(check("build"), failing(true))))
        }
        assertEquals(ReadyToMerge, standing(mergeable("unstable"), checks(failing(null))))
        assertEquals(NeedsAttention, standing(mergeable("clean"), checks(failing(null))))
        assertEquals(NeedsAttention, standing(""""mergeableState":"unstable","isMergeable":null"""))
    }

    @Test
    fun `a failure counts more than what still runs, and that more than conflicts`() {
        val running = check("build", null)
        assertEquals(NeedsAttention, standing(mergeable("blocked"), checks(running, failing(true))))
        assertEquals(Open, standing(mergeable("dirty"), checks(running)))
        assertEquals(NeedsAttention, standing(mergeable("dirty"), checks(check("build"))))
    }

    @Test
    fun `what waits for a review or for the base branch is open`() {
        assertEquals(Open, standing(mergeable("blocked"), checks(check("build"))))
        assertEquals(Open, standing(mergeable("behind"), checks(check("build"))))
    }

    @Test
    fun `it isn't guessed while GitHub works it out, or says a new word`() {
        assertNull(standing(mergeable("unknown")))
        assertNull(standing(mergeable("something_new")))
        assertNull(standing(""""mergeableState":null"""))
        assertEquals(ReadyToMerge, standing(""""state":"something_new""""))
    }

    @Test
    fun `the server's own numbers count where it left out some checks`() {
        assertEquals(NeedsAttention, standing(checks = checks(check("build"), total = 9, failed = 1)))
        assertEquals(Open, standing(checks = checks(check("build"), total = 9, pending = 1)))
        assertEquals(Open, standing(checks = checks(check("build"), total = 1, expected = "lint")))
    }
}
