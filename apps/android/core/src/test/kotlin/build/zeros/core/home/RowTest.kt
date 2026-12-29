package build.zeros.core.home

import build.zeros.core.Fixtures
import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceListResponse
import build.zeros.core.WorkspacePullRequest
import build.zeros.core.WorkspaceRepository
import build.zeros.core.WorkspaceSetup
import build.zeros.core.WorkspaceState
import build.zeros.core.live.LiveState
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals

class RowTest {
    private val workspace =
        Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page").workspaces.first().copy(
            state = ServerValue.Known(WorkspaceState.Running),
            setup = null,
            github = null,
            repositories = null,
            archivedAt = null,
        )

    private fun pullRequest(
        state: String?,
        number: Int? = 7,
    ) = WorkspacePullRequest(headSha = null, number = number, state = state, url = null)

    private fun marks(
        own: WorkspacePullRequest?,
        vararg repositories: WorkspacePullRequest?,
    ): String {
        val workspace =
            workspace.copy(
                github = own,
                repositories = repositories.map { WorkspaceRepository("example/r", it) }.ifEmpty { null },
            )
        return workspace.pullRequestMarks.joinToString(" ") { "${it.state}${it.count}" }
    }

    @Test
    fun `pull requests show one mark for each state, in the Mac's order`() {
        assertEquals("Open1", marks(pullRequest("ready")))
        assertEquals("Open1", marks(pullRequest("queued")))
        assertEquals("Open1", marks(pullRequest(null)))
        assertEquals("Merged1", marks(pullRequest("merged")))
        assertEquals("", marks(pullRequest("ready", number = null)))
        assertEquals("", marks(null))
        assertEquals(
            "Open1 Merged2",
            marks(null, pullRequest("merged"), pullRequest("ready"), pullRequest("merged"), null),
        )
        assertEquals("Draft1 Closed1", marks(pullRequest("merged"), pullRequest("closed"), pullRequest("draft")))
    }

    private fun state(
        vararg chats: LiveState,
        unread: Boolean = false,
        change: Workspace.() -> Workspace = { this },
    ): RowState {
        val workspace = workspace.change()
        val hasFailed = workspace.machineFailed || workspace.setupFailed
        return RowState.of(workspace, chats.toList(), AgentStatus.of(hasFailed, chats.toList(), unread))
    }

    @Test
    fun `a row says what weighs most`() {
        val failed: Workspace.() -> Workspace = { copy(state = ServerValue.Known(WorkspaceState.Failed)) }
        val setup: Workspace.() -> Workspace = { copy(setup = WorkspaceSetup("failed", 1, null)) }
        val stopped: Workspace.() -> Workspace = { copy(state = ServerValue.Known(WorkspaceState.Stopped)) }
        assertEquals(RowState.MachineFailed, state(LiveState.Waiting, change = failed))
        assertEquals(RowState.SetupFailed, state(LiveState.Waiting, change = setup))
        assertEquals(RowState.NeedsInput, state(LiveState.Working, LiveState.Waiting))
        assertEquals(RowState.Working, state(LiveState.Working, unread = true))
        assertEquals(RowState.Done, state(unread = true, change = stopped))
        assertEquals(RowState.Asleep, state(change = stopped))
        assertEquals(RowState.Idle, state(LiveState.Queued))
        assertEquals(RowState.Archived, state(unread = true) { failed().copy(archivedAt = "2026-01-02T00:00:00.000Z") })
        assertEquals(
            "MachineFailed SetupFailed NeedsInput Working Done",
            RowState.entries
                .filter {
                    it.speaks
                }.joinToString(" "),
        )
    }

    @Test
    fun `a setup failure in a later repository is visible from Home`() {
        val first = WorkspaceRepository(workspace.repository, null, setup = WorkspaceSetup("succeeded", 0, null))
        val other = WorkspaceRepository("example/tools", null, setup = WorkspaceSetup("failed", 1, null))
        assertEquals(RowState.SetupFailed, state { copy(setup = first.setup, repositories = listOf(first, other)) })
    }

    @Test
    fun `only a turn at work counts as working`() {
        for (state in LiveState.entries) {
            val expected =
                when (state) {
                    LiveState.Working -> AgentStatus.Working
                    LiveState.Waiting -> AgentStatus.NeedsYou
                    else -> AgentStatus.Idle
                }
            assertEquals(expected, AgentStatus.of(false, listOf(state), false), "$state")
        }
        assertEquals(AgentStatus.NeedsYou, AgentStatus.of(true, listOf(LiveState.Working), false))
    }

    private fun ages(hours: Number): Pair<String, String> {
        val now = Instant.ofEpochSecond(1_790_000_000)
        val at = now - Duration.ofSeconds((hours.toDouble() * 3600).toLong())
        return listOf(RowAge.short(at, now, ZoneOffset.UTC), RowAge.long(at, now, ZoneOffset.UTC))
            .map { "${it.count} ${it.unit}" }
            .let { (short, long) -> short to long }
    }

    /** Now is 14:13 on a day in September. */
    @Test
    fun `an age counts hours for half a day, then calendar days`() {
        assertEquals("0 Now" to "0 Now", ages(.01))
        assertEquals("0 Now" to "0 Now", ages(-1))
        assertEquals("3 Minutes" to "3 Minutes", ages(.05))
        assertEquals("11 Hours" to "11 Hours", ages(11))
        assertEquals("13 Hours" to "13 Hours", ages(13))
        assertEquals("1 Days" to "1 Days", ages(18))
        assertEquals("4 Days" to "4 Days", ages(3 * 24 + 15))
        assertEquals("13 Days" to "13 Days", ages(13 * 24))
        assertEquals("15 Days" to "2 Weeks", ages(15 * 24))
        assertEquals("64 Days" to "2 Months", ages(64 * 24))
        assertEquals("1 Years" to "1 Years", ages(400 * 24))
        assertEquals("2 Years" to "2 Years", ages(800 * 24))
    }
}
