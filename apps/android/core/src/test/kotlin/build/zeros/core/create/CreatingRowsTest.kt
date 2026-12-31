package build.zeros.core.create

import build.zeros.core.Placement
import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.composer.Draft
import build.zeros.core.home.AgentStatus
import build.zeros.core.home.GroupKey
import build.zeros.core.home.HomeContent
import build.zeros.core.home.HomeGroup
import build.zeros.core.home.HomePhone
import build.zeros.core.home.HomeRow
import build.zeros.core.home.HomeState
import build.zeros.core.home.HomeView
import build.zeros.core.home.RowState
import build.zeros.core.home.WorkspaceOwner
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class CreatingRowsTest {
    private val project = CreateProject("org", "Project", listOf(CreateRepository("Example/Project", "main")))
    private val draft = CreateDraft("org", project = project)
    private val item =
        PendingCreate(
            "start",
            1,
            draft,
            Draft(),
            emptyList(),
            CreateStage.Creating,
            workspaceId = "workspace",
            body = "request",
            key = "first",
        )
    private val workspace =
        HomePhone.workspace("Ready").copy(
            id = "Workspace",
            organizationId = "org",
            placement = ServerValue.Known(Placement.Cloud),
            state = ServerValue.Known(WorkspaceState.Running),
        )
    private val row =
        HomeRow(workspace, AgentStatus.Idle, RowState.Idle, WorkspaceOwner.Mine, emptyList(), false, false, null, null)
    private val home = HomeState("org", HomeContent.Rows, listOf(row))

    private fun creating(vararg items: PendingCreate) = CreateState(draft, items.associateBy { it.id })

    @Test
    fun onlyAnActiveCloudReceiptCanReplaceTheRunningRow() {
        val pending = home.pendingRows(creating(item))
        assertEquals(1, pending.size)
        assertTrue(home.withStarts(pending).rows.isEmpty())
        val unknown = item.copy(stage = CreateStage.Unknown)
        assertTrue(home.pendingRows(creating(unknown)).isEmpty())
        assertTrue(home.pendingRows(creating(item.copy(stopped = true, dispatched = true))).isEmpty())
        val local = row.copy(workspace = workspace.copy(placement = ServerValue.Known(Placement.Local)))
        assertEquals(listOf(local), home.copy(rows = listOf(local)).withStarts(pending).rows)
    }

    @Test
    fun groupsRespectHiddenAndArrangedRepositoriesAcrossSpellings() {
        val mine = GroupKey.Repository("example/project")
        val other = GroupKey.Repository("example/other")
        val second = item.copy(id = "next", startedAt = 2, workspaceId = null)
        val creating = creating(item, second)
        assertTrue(home.copy(view = HomeView().hide(mine, true)).pendingRows(creating).isEmpty())
        val view = HomeView().arrange(listOf(other, mine))
        val starts = home.pendingRows(creating)
        assertEquals(listOf(second, item), starts)
        val groups = listOf(HomeGroup(mine, listOf(row)), HomeGroup(other, emptyList()))
        assertEquals(listOf(other, mine), view.withStarts(groups, starts).map { it.key })
    }
}
