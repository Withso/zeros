package build.zeros.core.home

import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.RoomPhone.Companion.addSix
import build.zeros.core.rooms.RoomServer
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.WorkspaceRooms
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** The sessions of an organization's workspaces, between the live connection and the lists. */
@OptIn(ExperimentalCoroutinesApi::class)
class OpenRoomsTest {
    private val server = RoomServer().apply { addSix() }

    private fun home(test: suspend TestScope.(HomePhone) -> Unit) =
        runTest {
            val phone = HomePhone(this)
            val mine = workspace("a").copy(chatEdits = 1, readOnly = null, canExecute = null, canManage = null)
            phone.workspaces += listOf(mine, workspace("b"))
            phone.sessions = server::send
            phone.start()
            test(phone)
        }

    private fun TestScope.show(phone: HomePhone): WorkspaceRooms {
        val rooms = phone.home.rooms.open(id("a"))
        rooms.appear()
        runCurrent()
        return rooms
    }

    private val WorkspaceRooms.open get() =
        state.value.open
            .orEmpty()
            .map { it.id }

    @Test
    fun `a workspace has one list, whatever the case of its ID`() =
        home { phone ->
            val rooms = phone.home.rooms
            assertSame(rooms.open(id("a")), rooms.open(id("a").uppercase()))
            assertNotSame(rooms.open(id("a")), rooms.open(id("b")))
            runCurrent()
            assertEquals(emptyList(), server.news())
        }

    @Test
    fun `an open list follows the live connection and the workspace`() =
        home { phone ->
            val rooms = show(phone)
            assertEquals(listOf("rows", "snapshots", "easing", "note"), rooms.open)
            assertTrue(rooms.state.value.rights.canEdit)

            phone.home.heard(mapOf(id("a") to mapOf("easing" to LiveState.Waiting)))
            runCurrent()
            assertEquals(
                RoomState.NeedsYou,
                rooms.state.value
                    .room("easing")
                    ?.state,
            )

            server.add("later", "From the Mac")
            phone.home.notice(LiveNotice.ChatsChanged(id("a").uppercase(), mapOf("later" to 1)))
            advanceTimeBy(1.minutes)
            assertTrue("later" in rooms.open)

            phone.workspaces[0] = phone.workspaces[0].copy(archivedAt = "2026-01-03T00:00:00.000Z")
            phone.home.refresh()
            runCurrent()
            assertFalse(rooms.state.value.rights.canEdit)
        }

    @Test
    fun `the end of the access ends the list`() =
        home { phone ->
            val rooms = show(phone)
            phone.home.notice(LiveNotice.WorkspaceRemoved(id("a").uppercase()))
            runCurrent()
            server.news()
            rooms.appear()
            rooms.heard(LiveNotice.Everything)
            advanceTimeBy(20.minutes)
            assertEquals(emptyList(), server.news())
            assertNotSame(rooms, phone.home.rooms.open(id("a")))
        }

    private suspend fun HomePhone.copies(): List<String> =
        saved.readWorkspaces(account, HomePhone.ORGANIZATION, "rooms").keys.map { it.workspaceId }

    @Test
    fun `the end of the access takes the copy from the phone too`() =
        home { phone ->
            show(phone)
            advanceTimeBy(5.seconds)
            assertEquals(listOf(id("a")), phone.copies())
            phone.home.notice(LiveNotice.WorkspaceRemoved(id("a")))
            advanceTimeBy(5.seconds)
            assertEquals(emptyList(), phone.copies())
        }

    @Test
    fun `a workspace that went while the app was closed leaves no copy`() =
        home { phone ->
            show(phone)
            advanceTimeBy(5.seconds)
            phone.start()
            advanceTimeBy(5.seconds)
            assertEquals(listOf(id("a")), phone.copies())

            phone.workspaces.removeAt(0)
            phone.start()
            advanceTimeBy(5.seconds)
            assertEquals(emptyList(), phone.copies())
        }
}
