package build.zeros.core.pulls

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.changes.Checkout
import build.zeros.core.changes.Wakefulness
import build.zeros.core.changes.WorkspaceComputer
import build.zeros.core.pulls.FakeGithub.Companion.check
import build.zeros.core.pulls.FakeGithub.Companion.checks
import build.zeros.core.pulls.FakeGithub.Companion.pull
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.seconds

/** What lies on the computer of a workspace, and what the page of its pull request makes of it. */
@OptIn(ExperimentalCoroutinesApi::class)
class LocalBranchTest {
    private val github = FakeGithub()
    private val wakefulness = MutableStateFlow(Wakefulness.Awake)
    private val news = MutableSharedFlow<Unit>(extraBufferCapacity = 9)

    private var uncommitted = 0
    private var status = status()
    private val asked = mutableListOf<String>()

    /** What it does before it answers. */
    private var answer: suspend () -> Unit = {}

    private val computer =
        WorkspaceComputer { name, fields ->
            asked += "$name $fields"
            answer()
            WireJson.parseToJsonElement(
                if (name ==
                    "git.status"
                ) {
                    status
                } else {
                    """{"all":9,"uncommitted":$uncommitted}"""
                },
            )
        }

    private fun status(
        ahead: Int? = 0,
        behind: Int? = 0,
        conflicted: String = "",
        state: String? = null,
    ) = """{"staged":[],"unstaged":[],"untracked":["a"],"conflicted":[$conflicted],
        "conflictState":${state?.let { "\"$it\"" }},"ahead":$ahead,"behind":$behind,"upstream":null}"""

    private fun TestScope.page() = github.page(backgroundScope, local = LocalBranch("w", computer, wakefulness, news))

    private fun TestScope.wait(seconds: Int) {
        advanceTimeBy(seconds.seconds)
        runCurrent()
    }

    private fun PullRequestPage.assertIs(gap: BranchGap?) {
        val pull = checkNotNull(state.value.pull)
        assertEquals(gap, pull.gap)
        assertEquals(if (gap == null) PullRequestStanding.ReadyToMerge else PullRequestStanding.Open, pull.standing)
        assertNotNull(pull.merge)
    }

    @Test
    fun aKnownGapFollowsOnlyItsOwnCheckoutBackFromThePopup() =
        runTest {
            val page = page()
            val place = PullRequestPlace(FakeGithub.WORKSPACE, "withso/zeros", known = FakeGithub.known)
            val checkout = Checkout(place.repository, "src", "run-stream", "main")
            val session = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            session.cancel()
            uncommitted = 2
            page.refresh()
            page.assertIs(BranchGap.Uncommitted)
            page.close()
            val back = backgroundScope.launch { page.followSummary(place, checkout) }
            runCurrent()
            assertEquals(
                PullStatus.Open,
                page.summary.value
                    ?.details
                    ?.status,
            )
            back.cancel()
            wakefulness.value = Wakefulness.Asleep
            val before = asked.size
            backgroundScope.launch { page.followSummary(place, checkout.copy(path = "elsewhere")) }
            runCurrent()
            assertEquals(
                PullStatus.Ready,
                page.summary.value
                    ?.details
                    ?.status,
            )
            assertEquals(before, asked.size)
        }

    @Test
    fun `it asks the computer for both, in its own words`() =
        runTest {
            page().refresh()
            val fields = """{"workspaceId":"w"}"""
            assertEquals(setOf("git.status $fields", "git.changeCounts $fields"), asked.toSet())
            assertEquals(2, asked.size)
        }

    @Test
    fun `the first gap in the order of the Mac holds the merge up`() =
        runTest {
            val page = page()
            page.refresh()
            page.assertIs(null)

            status = status(ahead = null, behind = null)
            page.refresh()
            page.assertIs(null)

            status = status(behind = 2)
            page.refresh()
            page.assertIs(BranchGap.Behind)

            status = status(ahead = 1)
            page.refresh()
            page.assertIs(BranchGap.Ahead)

            status = status(ahead = 1, behind = 2)
            page.refresh()
            page.assertIs(BranchGap.Diverged)

            uncommitted = 3
            page.refresh()
            page.assertIs(BranchGap.Uncommitted)

            status = status(ahead = 1, state = "rebase")
            page.refresh()
            page.assertIs(BranchGap.Conflicts)

            status = status(conflicted = """{"path":"a","status":"conflicted"}""")
            page.refresh()
            page.assertIs(BranchGap.Conflicts)
        }

    @Test
    fun `what isn't ready anyway says nothing about it`() =
        runTest {
            uncommitted = 1
            github.checks = checks(check("tests", "failure"))
            val page = page()
            page.refresh()
            val pull = checkNotNull(page.state.value.pull)
            assertEquals(PullRequestStanding.NeedsAttention, pull.standing)
            assertNull(pull.gap)
            assertNotNull(pull.fix)
        }

    @Test
    fun `it is never called ready before the computer answered`() =
        runTest {
            uncommitted = 1
            answer = { delay(5.seconds) }
            val page = page()
            val seen = mutableListOf<PullRequestStanding?>()
            backgroundScope.launch { page.state.collect { seen += it.pull?.standing } }
            backgroundScope.launch { page.stayCurrent() }
            wait(6)
            page.assertIs(BranchGap.Uncommitted)
            assertEquals(setOf<PullRequestStanding?>(PullRequestStanding.Open), seen.toSet())
        }

    @Test
    fun `a workspace that sleeps is not asked, and one that doesn't answer stops nothing`() =
        runTest {
            uncommitted = 1
            wakefulness.value = Wakefulness.Asleep
            val page = page()
            page.refresh()
            page.assertIs(null)
            assertEquals(emptyList(), asked)

            wakefulness.value = Wakefulness.Awake
            answer = { throw CloudFailure(CloudFailure.Reason.Unreachable) }
            page.refresh()
            page.assertIs(null)

            answer = { awaitCancellation() }
            backgroundScope.launch { page.refresh() }
            wait(11)
            page.assertIs(null)
            assertEquals(false, page.state.value.isLoading)
        }

    @Test
    fun `without an answer the last one counts, until it sleeps`() =
        runTest {
            uncommitted = 1
            val page = page()
            backgroundScope.launch { page.stayCurrent() }
            runCurrent()
            page.assertIs(BranchGap.Uncommitted)
            answer = { throw CloudFailure(CloudFailure.Reason.Unreachable) }
            page.refresh()
            page.assertIs(BranchGap.Uncommitted)

            wakefulness.value = Wakefulness.Asleep
            wait(1)
            page.assertIs(null)

            answer = {}
            wakefulness.value = Wakefulness.Awake
            wait(1)
            page.assertIs(BranchGap.Uncommitted)
        }

    @Test
    fun `news of its files are read once, and only on screen`() =
        runTest {
            uncommitted = 1
            val page = page()
            val screen = backgroundScope.launch { page.stayCurrent() }
            runCurrent()
            asked.clear()
            github.news()

            uncommitted = 0
            repeat(5) { news.tryEmit(Unit) }
            wait(1)
            page.assertIs(null)
            // The first of them, and one more for all that came in the meantime.
            assertEquals(4, asked.size)
            assertEquals(emptyMap(), github.news())

            screen.cancel()
            asked.clear()
            news.tryEmit(Unit)
            wait(5)
            assertEquals(emptyList(), asked)
        }

    @Test
    fun `after the merge nobody asks for it`() =
        runTest {
            github.pull = pull(""""state":"merged","mergedAt":5""")
            val page = page()
            page.refresh()
            asked.clear()
            page.refresh()
            assertEquals(emptyList(), asked)
        }
}
