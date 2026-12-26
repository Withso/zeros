package build.zeros.core.rooms

import build.zeros.core.Fixtures
import build.zeros.core.ServerValue
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceRepository
import build.zeros.core.WorkspaceResponse
import build.zeros.core.WorkspaceState
import build.zeros.core.home.PullRequestState
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DetailsTest {
    private fun github(
        number: Int?,
        state: String?,
        branch: String? = null,
    ) = WorkspacePullRequest(null, number, state, "https://github.com/example/project/pull/$number", null, branch)

    @Test
    fun `reads the recorded document`() {
        val workspace = Fixtures.read<WorkspaceResponse>("workspace-detail-response").workspace
        val details = Details.of(workspace, "11111111-1111-4111-8111-111111111111")

        assertEquals("Project", details.name)
        val url = "https://github.com/example/project/pull/12"
        val pullRequest = DetailsPullRequest(12, PullRequestState.Draft, url)
        assertEquals(
            listOf(DetailsRepository("example/project", "zeros/project", pullRequest)),
            details.repositories,
        )
        assertEquals(DetailsState.Asleep, details.state)
        assertTrue(details.isMine)
        assertEquals(Instant.parse("2026-01-01T00:00:00Z"), details.madeAt)
        assertNull(details.setup)
        assertNull(details.failure)
    }

    @Test
    fun `every repository has its own branch and pull request`() {
        val workspace =
            ownWorkspace().copy(
                branch = "run-stream",
                github = github(1, "merged"),
                repositories =
                    listOf(
                        WorkspaceRepository("example/project", null),
                        WorkspaceRepository("example/site", github(412, "ready", "zeros/site")),
                        WorkspaceRepository("example/docs", github(null, null)),
                        WorkspaceRepository("example/app", null, branch = "zeros/app"),
                    ),
            )
        val (project, site, docs, app) = Details.of(workspace, "me").repositories

        assertEquals(DetailsRepository("example/project", "run-stream", null), project)
        assertEquals("zeros/site", site.branch)
        assertEquals(PullRequestState.Open, site.pullRequest?.state)
        assertEquals(DetailsRepository("example/docs", null, null), docs)
        assertEquals("zeros/app", app.branch)
    }

    @Test
    fun `the branch is the one GitHub was last told of`() {
        val workspace = ownWorkspace().copy(branch = "first", github = github(7, "closed", "renamed"))
        val repository = Details.of(workspace, "me").repositories.single()

        assertEquals("renamed", repository.branch)
        assertEquals(PullRequestState.Closed, repository.pullRequest?.state)
        assertNull(
            Details
                .of(ownWorkspace().copy(branch = ""), "me")
                .repositories
                .single()
                .branch,
        )
    }

    @Test
    fun `who made it isn't who runs it now`() {
        val shared = ownWorkspace().copy(following = false, createdByUserId = "maya", creatorUserId = "me")
        assertEquals("maya", Details.of(shared, "me").makerId)
        assertFalse(Details.of(shared, "me").isMine)
        assertTrue(Details.of(shared, "maya").isMine)

        val unsaid = Details.of(shared.copy(createdByUserId = null), "me")
        assertNull(unsaid.makerId)
        assertFalse(unsaid.isMine)
    }

    @Test
    fun `a time that can't be read is left out`() {
        assertNull(Details.of(ownWorkspace().copy(createdAt = "yesterday"), "me").madeAt)
    }

    @Test
    fun `the state has the words of the Mac`() {
        fun state(state: WorkspaceState) = DetailsState.of(ownWorkspace(state))
        assertEquals(DetailsState.SettingUp, state(WorkspaceState.Creating))
        assertEquals(DetailsState.Awake, state(WorkspaceState.Running))
        assertEquals(DetailsState.Starting, state(WorkspaceState.Starting))
        assertEquals(DetailsState.Asleep, state(WorkspaceState.Stopped))
        assertEquals(DetailsState.Stopping, state(WorkspaceState.Stopping))
        assertEquals(DetailsState.Failed, state(WorkspaceState.Failed))
        assertNull(state(WorkspaceState.Deleting))
        assertNull(DetailsState.of(ownWorkspace().copy(state = ServerValue.Unknown("restoring"))))
        assertEquals(DetailsState.Archived, DetailsState.of(ownWorkspace().copy(archivedAt = ARCHIVED)))
    }

    @Test
    fun `the title names the state only while it is worth a word`() {
        fun word(state: WorkspaceState) = DetailsState.inTitle(ownWorkspace(state))
        assertNull(word(WorkspaceState.Running))
        assertEquals(DetailsState.Asleep, word(WorkspaceState.Stopped))
        assertEquals(DetailsState.Failed, word(WorkspaceState.Failed))
        assertNull(DetailsState.inTitle(ownWorkspace(WorkspaceState.Stopped).copy(archivedAt = ARCHIVED)))
    }

    @Test
    fun `a failure that a start repairs says so, unless its own words do`() {
        val failed = ownWorkspace(WorkspaceState.Failed)

        fun failure(
            code: String?,
            recoverable: Boolean? = null,
        ) = Details.of(failed.copy(errorCode = code, recoverable = recoverable), "me").failure

        assertEquals(DetailsFailure("worker_boot_timeout", false), failure("worker_boot_timeout"))
        assertEquals(DetailsFailure("worker_boot_timeout", true), failure("worker_boot_timeout", true))
        assertEquals(DetailsFailure("checkpoint_restore_failed", false), failure("checkpoint_restore_failed", true))
        assertEquals(DetailsFailure(null, false), failure(null))
        assertNull(Details.of(ownWorkspace().copy(errorCode = "worker_boot_timeout"), "me").failure)
    }
}
