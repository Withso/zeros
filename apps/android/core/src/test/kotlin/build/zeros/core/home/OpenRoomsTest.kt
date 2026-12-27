package build.zeros.core.home

import build.zeros.core.home.HomePhone.Companion.id
import build.zeros.core.home.HomePhone.Companion.workspace
import build.zeros.core.live.LiveNotice
import build.zeros.core.live.LiveState
import build.zeros.core.rooms.RoomPhone.Companion.addSix
import build.zeros.core.rooms.RoomServer
import build.zeros.core.rooms.RoomState
import build.zeros.core.rooms.RoomsState
import build.zeros.core.rooms.WorkspaceRooms
import build.zeros.core.send.MessageContent
import build.zeros.core.send.SendPhone
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotSame
import kotlin.test.assertNull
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
            val again = phone.home.rooms.open(id("a"))
            assertNotSame(rooms, again)
            assertFalse(again.state.value.isGone, "the access can come back")
        }

    @Test
    fun `the end of the access is said at once, and nobody waits for the list any more`() =
        home { phone ->
            server.holds["chats"] = CompletableDeferred()
            val rooms = show(phone)
            assertNull(rooms.state.value.open)
            assertTrue(rooms.state.value.isLoading)
            val waiting = async { rooms.refresh() }
            runCurrent()

            phone.home.notice(LiveNotice.WorkspaceRemoved(id("a")))
            assertEquals(RoomsState(failure = rooms.state.value.failure), rooms.state.value)
            assertTrue(rooms.state.value.isGone)
            assertFalse(waiting.await())
            assertFalse(rooms.refresh())
            assertFalse(rooms.reopen("film"))
            rooms.follow("rows")
            rooms.show(rooms.start())
            rooms.appear()
            runCurrent()
            assertTrue(rooms.state.value.isGone)
            assertNull(rooms.state.value.current)
        }

    private fun TestScope.send(
        phone: HomePhone,
        text: String,
    ) {
        backgroundScope.launch {
            phone.home.senders
                .open(id("a"), "chat")
                .send(MessageContent(text), SendPhone.OPTIONS)
        }
        runCurrent()
    }

    /** A new session whose messages wait for the network, and then the person taps "Close chat". */
    private fun TestScope.askUnsent(
        phone: HomePhone,
        vararg texts: String = arrayOf("first"),
    ): WorkspaceRooms {
        val rooms = show(phone)
        phone.hasNetwork.value = false
        texts.forEach { send(phone, it) }
        rooms.keep(setOf("chat"))
        rooms.show("chat")
        rooms.close("chat")
        runCurrent()
        val state = rooms.state.value
        assertEquals("chat", state.question?.id)
        assertEquals(texts.size, state.unsent)
        assertTrue("chat" in rooms.open)
        return rooms
    }

    @Test
    fun `a new session that stays keeps all that waits, also after a restart`() =
        home { phone ->
            val rooms = askUnsent(phone, "first", "second")
            rooms.answer(closes = false)
            runCurrent()
            assertNull(rooms.state.value.question)
            assertEquals(0, rooms.state.value.unsent)
            assertTrue("chat" in rooms.open)

            phone.start()
            advanceTimeBy(1.minutes)
            assertEquals(emptyList(), phone.prompts.texts)
            phone.hasNetwork.value = true
            advanceTimeBy(10.seconds)
            assertEquals(listOf("first"), phone.prompts.texts)
            phone.hasNetwork.value = false
            runCurrent()
            val state =
                phone.home.senders
                    .open(id("a"), "chat")
                    .state.value
            assertEquals(listOf("first", "second"), state.rows.map { it.message.content.text })
            assertEquals(listOf(true, false), state.rows.map { it.isOnServer })
        }

    @Test
    fun `the question goes when the message leaves after all`() =
        home { phone ->
            val rooms = askUnsent(phone)
            phone.hasNetwork.value = true
            advanceTimeBy(10.seconds)
            assertEquals(listOf("first"), phone.prompts.texts)
            assertNull(rooms.state.value.question)
            assertEquals(0, rooms.state.value.unsent)
            assertTrue("chat" in rooms.open)
            // Else it asks for ever how that ends.
            phone.hasNetwork.value = false
        }

    /** A new session whose first message waits for the network, and then it is closed. */
    private fun TestScope.closeUnsent(phone: HomePhone): WorkspaceRooms {
        val rooms = askUnsent(phone)
        rooms.answer(closes = true)
        runCurrent()
        assertFalse("chat" in rooms.open)
        phone.hasNetwork.value = true
        advanceTimeBy(5.seconds)
        assertEquals(emptyList(), phone.prompts.texts)
        return rooms
    }

    @Test
    fun `the first message of a new session that is closed never goes, also after a restart`() =
        home { phone ->
            val rooms = closeUnsent(phone)
            rooms.forgetClosed(checkNotNull(rooms.state.value.justClosed))
            advanceTimeBy(1.minutes)
            assertEquals(emptyList(), phone.prompts.texts)
            assertFalse("chat" in rooms.open)
            phone.start()
            advanceTimeBy(1.minutes)
            assertEquals(emptyList(), phone.prompts.texts)
        }

    @Test
    fun `the first message goes once its session is brought back`() =
        home { phone ->
            val rooms = closeUnsent(phone)
            rooms.undo()
            advanceTimeBy(10.seconds)
            assertEquals(listOf("first"), phone.prompts.texts)
            assertTrue("chat" in rooms.open)
            // Else it asks for ever how that ends.
            phone.hasNetwork.value = false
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
