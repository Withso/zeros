package build.zeros.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AccountTest {
    @Test
    fun `reads who is signed in and their organizations`() {
        val me = Fixtures.read<MeResponse>("me")

        assertEquals("11111111-1111-4111-8111-111111111111", me.user.id)
        assertNull(me.user.displayName)
        val organization = me.organizations.single()
        assertEquals("Example", organization.name)
        assertEquals("example", organization.slug)
        assertEquals("owner", organization.role)
        assertTrue(organization.isPersonal)
        assertTrue(organization.workspaceCapabilities.cloud)
    }
}
