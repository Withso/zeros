package build.zeros.core.rooms

import build.zeros.core.ServerValue
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceState
import build.zeros.core.home.Connection
import build.zeros.core.home.HomePhone
import build.zeros.core.rooms.SessionNotice.Lasting
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.seconds

/** A workspace of the person who holds the phone, awake. */
internal fun ownWorkspace(state: WorkspaceState = WorkspaceState.Running): Workspace =
    HomePhone.workspace("a").copy(
        state = ServerValue.Known(state),
        readOnly = null,
        canExecute = null,
        canManage = null,
        chatEdits = 1,
    )

internal const val ARCHIVED = "2026-01-02T00:00:00.000Z"

@OptIn(ExperimentalCoroutinesApi::class)
class SessionNoticeTest {
    private fun notice(
        passing: SessionNotice.Passing? = null,
        connection: Connection = Connection.Live,
        isMissed: Boolean = false,
        workspace: Workspace? = ownWorkspace(),
        hasSession: Boolean = true,
    ) = SessionNotice.of(
        passing,
        connection,
        isMissed,
        workspace?.let { SessionRights.of(it, "me") },
        hasSession,
    )

    private val archivedOfOthers = ownWorkspace().copy(creatorUserId = "maya", archivedAt = ARCHIVED)
    private val ofOthers = ownWorkspace().copy(creatorUserId = "maya")

    @Test
    fun `one thing is said at a time, the most important first`() {
        val offline = notice(connection = Connection.Offline, isMissed = true, workspace = archivedOfOthers)
        val reconnecting = notice(connection = Connection.Reconnecting, isMissed = true, workspace = archivedOfOthers)

        assertEquals(Lasting.Offline, offline)
        assertEquals(Lasting.Reconnecting, reconnecting)
        assertEquals(Lasting.NotUpToDate, notice(isMissed = true, workspace = archivedOfOthers))
        assertEquals(Lasting.Archived, notice(workspace = archivedOfOthers))
        assertEquals(Lasting.ViewOnly, notice(workspace = ofOthers))
        assertNull(notice())
        assertNull(notice(workspace = null))
    }

    @Test
    fun `what was just done comes before everything that lasts`() {
        val closed = SessionNotice.ChatClosed("chat")

        assertEquals(closed, notice(closed, Connection.Offline, isMissed = true, workspace = archivedOfOthers))
    }

    @Test
    fun `an empty screen says itself why it is empty`() {
        assertNull(notice(connection = Connection.Offline, hasSession = false))
        assertNull(notice(isMissed = true, hasSession = false))
        assertEquals(
            Lasting.Archived,
            notice(connection = Connection.Offline, workspace = archivedOfOthers, hasSession = false),
        )
    }

    @Test
    fun `a sleeping workspace needs no notice`() {
        assertNull(notice(workspace = ownWorkspace(WorkspaceState.Stopped)))
    }

    @Test
    fun `what was done is said for its time, and a second one begins anew`() =
        runTest {
            val notices = SessionNotices(backgroundScope)
            val first = SessionNotice.ChatClosed("first")
            val second = SessionNotice.ChatClosed("second", "Snapshots")

            notices.say(first)
            advanceTimeBy(5.seconds)
            assertEquals(first, notices.passing.value)
            notices.say(second)
            advanceTimeBy(5.seconds)
            assertEquals(second, notices.passing.value)
            advanceTimeBy(1.seconds)
            runCurrent()
            assertNull(notices.passing.value)
        }

    @Test
    fun `undo takes away its own notice and no other`() =
        runTest {
            val notices = SessionNotices(backgroundScope)
            val closed = SessionNotice.ChatClosed("first")

            notices.say(closed)
            notices.end(closed)
            runCurrent()
            assertNull(notices.passing.value)

            notices.say(closed)
            notices.say(SessionNotice.Copied)
            notices.end(closed)
            runCurrent()
            assertEquals(SessionNotice.Copied, notices.passing.value)
        }

    @Test
    fun `whoever needs more time gets it`() =
        runTest {
            val notices = SessionNotices(backgroundScope) { 20.seconds }

            notices.say(SessionNotice.Copied)
            advanceTimeBy(19.seconds)
            assertEquals(SessionNotice.Copied, notices.passing.value)
            advanceTimeBy(2.seconds)
            assertNull(notices.passing.value)
        }
}
