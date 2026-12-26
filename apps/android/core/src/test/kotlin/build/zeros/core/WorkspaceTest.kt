package build.zeros.core

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class WorkspaceTest {
    @Test
    fun `reads one workspace and its pull request`() {
        val workspace = Fixtures.read<WorkspaceResponse>("workspace-detail-response").workspace

        assertEquals(WorkspaceState.Stopped, workspace.state.known)
        assertEquals(42, workspace.number)
        assertEquals(12, workspace.github?.number)
        assertEquals("draft", workspace.github?.state)
        assertEquals(1, workspace.capabilities.promptOutbox)
        assertEquals(
            WorkspaceAddress(Placement.Cloud, workspace.organizationId, workspace.id),
            workspace.address,
        )
    }

    @Test
    fun `reads the answers to starting and stopping`() {
        val started = Fixtures.read<WorkspaceResponse>("workspace-start-response").workspace
        val stopped = Fixtures.read<WorkspaceResponse>("workspace-stop-response").workspace

        assertEquals(WorkspaceState.Starting, started.state.known)
        assertEquals(WorkspaceState.Stopping, stopped.state.known)
    }

    @Test
    fun `a newer server's values don't hide the list and are kept as sent`() {
        val page = Fixtures.read<WorkspaceListResponse>("workspaces-list-new-values")
        val workspace = page.workspaces.single()

        assertEquals(ServerValue.Unknown("restoring"), workspace.state)
        assertEquals(ServerValue.Unknown("future-agent"), workspace.capabilities.agents.last())
        assertEquals(page, WireJson.decodeFromString(WireJson.encodeToString(page)))
        val sent =
            Fixtures
                .json("workspaces-list-new-values")
                .jsonObject
                .getValue("workspaces")
                .jsonArray
                .single()
        val kept = WireJson.encodeToJsonElement(Workspace.serializer(), workspace).jsonObject
        assertEquals(sent.jsonObject["state"], kept["state"])
        assertEquals(sent.jsonObject["placement"], kept["placement"])
    }

    @Test
    fun `reads what a newer server says about a private workspace and each repository`() {
        val recorded =
            Fixtures
                .json("workspace-detail-response")
                .jsonObject
                .getValue("workspace")
                .jsonObject
        val older = WireJson.decodeFromJsonElement<Workspace>(recorded)
        assertNull(older.privateOwnerUserId)

        val more =
            """{"privateOwnerUserId":"ada","repositories":[
            {"repository":"example/site","checkoutPath":"site","branch":"zeros/site","baseBranch":"main"},
            {"repository":"example/docs","checkoutPath":"docs"}]}"""
        val sent = JsonObject(recorded + WireJson.parseToJsonElement(more).jsonObject)
        val workspace = WireJson.decodeFromJsonElement<Workspace>(sent)
        assertEquals("ada", workspace.privateOwnerUserId)
        val repositories = listOf("example/site" to "zeros/site", "example/docs" to null)
        assertEquals(repositories, workspace.repositories?.map { it.repository to it.branch })
        assertEquals(listOf("main", null), workspace.repositories?.map { it.baseBranch })
        assertEquals(workspace, WireJson.decodeFromString(WireJson.encodeToString(workspace)))
    }

    @Test
    fun `a reply without a required field is refused`() {
        assertFailsWith<SerializationException> {
            WireJson.decodeFromString<WorkspaceResponse>("""{"workspace":{"id":"a"}}""")
        }
    }

    @Test
    fun `permission decides what a member may do, not their role`() {
        val (reader, writer) = Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page").workspaces

        assertEquals(WorkspaceAccess.Available(canExecute = false, canManage = true), reader.access("viewer"))
        assertEquals(WorkspaceAccess.Available(canExecute = true, canManage = true), writer.access("viewer"))
    }

    @Test
    fun `only its creator may use a personal workspace`() {
        val workspace = personalWorkspace()
        val creator = checkNotNull(workspace.creatorUserId)

        assertEquals(WorkspaceAccess.Available(canExecute = true, canManage = true), workspace.access(creator))
        assertEquals(WorkspaceAccess.Available(canExecute = false, canManage = false), workspace.access("other"))
    }

    @Test
    fun `a team's own workspace is not available in this version`() {
        assertEquals(WorkspaceAccess.Unavailable, personalWorkspace().copy(creatorUserId = null).access("viewer"))
    }

    @Test
    fun `only cloud workspaces can be used, and an unknown placement has no address`() {
        val workspace = personalWorkspace()
        val creator = checkNotNull(workspace.creatorUserId)

        for (placement in listOf(Placement.Local, Placement.Remote)) {
            val elsewhere = workspace.copy(placement = ServerValue.Known(placement))
            assertEquals(WorkspaceAccess.Unavailable, elsewhere.access(creator))
            assertEquals(placement, elsewhere.address?.placement)
        }
        val future = workspace.copy(placement = ServerValue.Unknown("orbit"))
        assertEquals(WorkspaceAccess.Unavailable, future.access(creator))
        assertNull(future.address)
    }

    private fun personalWorkspace(): Workspace =
        Fixtures.read<WorkspaceListResponse>("workspaces-list-response").workspaces.first()
}
