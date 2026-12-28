package build.zeros.core.changes

import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceRepository
import build.zeros.core.home.PullRequestState
import build.zeros.core.pulls.PullRequestDetails
import build.zeros.core.pulls.PullRequestPageState
import build.zeros.core.pulls.PullRequestStanding
import kotlinx.coroutines.test.TestScope
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/** What the end of a turn says about the pull request. */
class ChangesTurnTest {
    private val workspace = ChangesPhone(TestScope()).workspace.value.copy(repositories = null)

    @Test
    fun `the words of the server have their states, and an unknown one has none`() {
        val states =
            mapOf(
                "ready" to PullRequestState.Open,
                "open" to PullRequestState.Open,
                "draft" to PullRequestState.Draft,
                "merged" to PullRequestState.Merged,
                "closed" to PullRequestState.Closed,
                "queued" to null,
                "" to null,
                null to null,
            )
        for ((word, state) in states) {
            assertEquals(TurnPullRequest(412, "Rows", state), with(pull(word)).turnPullRequest(), "$word")
        }
    }

    @Test
    fun `without a number there is none`() {
        assertNull(workspace.copy(github = null).turnPullRequest())
        assertNull(with(pull("ready", number = null)).turnPullRequest())
        val old = page(PullRequestStanding.Open)
        assertNull(with(pull(null, number = null)).turnPullRequest(old), "the branch is another one now")
    }

    @Test
    fun `it is the one of the first repository`() {
        val repositories =
            listOf(
                WorkspaceRepository("team/other", pull("draft", number = 7)),
                WorkspaceRepository(workspace.repository.uppercase(), pull("closed")),
            )
        val several = with(pull("ready", number = 9)).copy(repositories = repositories)
        assertEquals(TurnPullRequest(412, "Rows", PullRequestState.Closed), several.turnPullRequest())
    }

    @Test
    fun aPageFromAnotherRepositoryOrCheckoutCannotSupplyTheRow() {
        val current = with(pull(null, title = null).copy(branch = "next", baseBranch = "release"))
        val previous = checkNotNull(page(PullRequestStanding.Merged).pull)
        for (old in listOf(
            previous.copy(repository = "another/repo"),
            previous.copy(branch = "old"),
            previous.copy(base = "main"),
        )) {
            assertEquals(TurnPullRequest(412, null, null), current.turnPullRequest(PullRequestPageState(old)))
        }
    }

    @Test
    fun `the page fills in what the workspace doesn't know`() {
        val bare = with(pull(null, title = null))
        val states =
            mapOf(
                PullRequestStanding.Open to PullRequestState.Open,
                PullRequestStanding.NeedsAttention to PullRequestState.Open,
                PullRequestStanding.ReadyToMerge to PullRequestState.Open,
                PullRequestStanding.Draft to PullRequestState.Draft,
                PullRequestStanding.Merged to PullRequestState.Merged,
                PullRequestStanding.Closed to PullRequestState.Closed,
            )
        assertEquals(PullRequestStanding.entries.toSet(), states.keys)
        for ((standing, state) in states) {
            assertEquals(TurnPullRequest(412, "From GitHub", state), bare.turnPullRequest(page(standing)))
        }
        val another = page(PullRequestStanding.Merged, number = 411)
        assertEquals(TurnPullRequest(412, null, null), bare.turnPullRequest(another))
        val unread = PullRequestPageState(page(PullRequestStanding.Open).pull?.copy(changedFiles = null))
        assertEquals(TurnPullRequest(412, null, null), bare.turnPullRequest(unread), "the page only guesses")
    }

    @Test
    fun `the workspace has the later news, except of a merge`() {
        val open = with(pull("ready"))
        assertEquals(PullRequestState.Merged, open.turnPullRequest(page(PullRequestStanding.Merged))?.state)
        assertEquals(PullRequestState.Open, open.turnPullRequest(page(PullRequestStanding.Draft))?.state)
        val merged = with(pull("merged"))
        assertEquals(PullRequestState.Merged, merged.turnPullRequest(page(PullRequestStanding.ReadyToMerge))?.state)
    }

    private fun with(pull: WorkspacePullRequest) = workspace.copy(github = pull)

    private fun pull(
        state: String?,
        number: Int? = 412,
        title: String? = "Rows",
    ) = WorkspacePullRequest(headSha = null, number = number, state = state, url = null, title = title)

    /** As GitHub answered it. */
    private fun page(
        standing: PullRequestStanding,
        number: Int = 412,
    ) = PullRequestPageState(
        PullRequestDetails(
            number = number,
            repository = workspace.repository,
            standing = standing,
            title = "From GitHub",
            url = null,
            branch = null,
            base = null,
            changedFiles = 5,
        ),
    )
}
