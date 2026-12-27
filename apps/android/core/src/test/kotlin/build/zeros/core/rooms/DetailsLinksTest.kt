package build.zeros.core.rooms

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class DetailsLinksTest {
    private val workspace = ownWorkspace().copy(number = 42)

    private fun links(slug: String?) = DetailsLinks("app.zeros.build", slug)

    @Test
    fun `a workspace and its sessions go by the number`() {
        assertEquals("https://app.zeros.build/withso/w/42", links("Withso").workspace(workspace))
        assertEquals(
            "https://app.zeros.build/withso/w/42?session=chat%3A1.a_b-c",
            links("withso").chat(workspace, "chat:1.a_b-c"),
        )
    }

    @Test
    fun `without a number or a name for the organization, the ID stands in, but not for a session`() {
        val byId = "https://app.zeros.build/workspace/${workspace.id}"
        val unnumbered = workspace.copy(number = null)

        assertEquals(byId, links("withso").workspace(unnumbered))
        assertNull(links("withso").chat(unnumbered, "chat"))
        for (slug in listOf(null, "", "w", "personal", "with so", "-withso", "a".repeat(101))) {
            assertEquals(byId, links(slug).workspace(workspace), slug)
            assertNull(links(slug).chat(workspace, "chat"), slug)
        }
    }

    @Test
    fun `a private workspace has no link, because nobody else could open it`() {
        val private = workspace.copy(privateOwnerUserId = "me")
        assertNull(links("withso").workspace(private))
        assertNull(links("withso").workspace(private.copy(number = null)))
        assertNull(links("withso").chat(private, "chat"))
    }

    @Test
    fun `an ID that doesn't belong into an address makes no link`() {
        assertNull(links("withso").chat(workspace, "a chat"))
        assertNull(links("withso").chat(workspace, ""))
        assertNull(links(null).workspace(workspace.copy(id = "account/keys")))
    }
}
