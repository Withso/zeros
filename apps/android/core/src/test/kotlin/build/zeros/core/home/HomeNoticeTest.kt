package build.zeros.core.home

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class HomeNoticeTest {
    private fun notice(
        content: HomeContent = HomeContent.Rows,
        connection: Connection = Connection.Live,
        isMissed: Boolean = false,
        isViewOnly: Boolean = false,
    ) = HomeNotice.of(HomeState("org", content, isMissed = isMissed), connection, isViewOnly)

    @Test
    fun `one thing is said at a time, the most important first`() {
        assertEquals(HomeNotice.Offline, notice(connection = Connection.Offline, isMissed = true, isViewOnly = true))
        assertEquals(
            HomeNotice.Reconnecting,
            notice(connection = Connection.Reconnecting, isMissed = true, isViewOnly = true),
        )
        assertEquals(HomeNotice.NotUpToDate, notice(HomeContent.Empty, isMissed = true, isViewOnly = true))
        assertEquals(HomeNotice.ViewOnly, notice(isViewOnly = true))
        assertNull(notice())
    }

    @Test
    fun `without a list only the right to read is said`() {
        assertNull(notice(HomeContent.Loading, Connection.Offline))
        assertEquals(HomeNotice.ViewOnly, notice(HomeContent.Loading, Connection.Offline, isViewOnly = true))
        assertNull(notice(HomeContent.Unavailable, Connection.Offline, isMissed = true, isViewOnly = true))
    }
}
