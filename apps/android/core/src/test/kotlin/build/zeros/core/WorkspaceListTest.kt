package build.zeros.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class WorkspaceListTest {
    private val organization = "22222222-2222-4222-8222-222222222222"

    @Test
    fun `the first page names every filter`() {
        assertEquals(
            listOf("organizationId" to organization, "archived" to "exclude", "limit" to "50"),
            WorkspaceListQuery(organization).parameters,
        )
    }

    @Test
    fun `the next page keeps the filters and adds the cursor`() {
        val page = Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page")
        val query = WorkspaceListQuery(organization, ArchivedFilter.Only, limit = 12, mine = true)

        assertEquals(
            listOf(
                "organizationId" to organization,
                "archived" to "only",
                "limit" to "12",
                "cursor" to "opaque-cursor",
                "mine" to "1",
            ),
            query.next(page)?.parameters,
        )
        assertNull(query.next(Fixtures.read("workspaces-list-empty-response")))
    }

    @Test
    fun `the page size stays within what the server accepts`() {
        for ((asked, sent) in listOf(0 to "1", 201 to "200")) {
            assertEquals(sent, WorkspaceListQuery(organization, limit = asked).parameters.toMap()["limit"])
        }
    }

    @Test
    fun `a personal organization's one answer is filtered here`() {
        val page = Fixtures.read<WorkspaceListResponse>("workspaces-list-personal-archived")

        assertEquals(emptyList(), WorkspaceListQuery(organization).workspacesIn(page))
        assertEquals(page.workspaces, WorkspaceListQuery(organization, ArchivedFilter.Only).workspacesIn(page))
    }

    @Test
    fun `a shared organization's page is already filtered`() {
        val page = Fixtures.read<WorkspaceListResponse>("workspaces-list-shared-page")

        assertEquals(page.workspaces, WorkspaceListQuery(organization, ArchivedFilter.Only).workspacesIn(page))
    }
}
