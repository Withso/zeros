package build.zeros.core.rooms

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What the title, the menu and the search make of the sessions. */
class RoomTest {
    private fun room(
        id: String,
        state: RoomState = RoomState.Read,
        title: String? = id,
        isClosed: Boolean = false,
    ) = Room(id, title, state = state, isClosed = isClosed)

    @Test
    fun `the title says first that someone is needed, then that an agent works`() {
        val quiet = room("a")
        val done = room("b", RoomState.Done)
        val works = room("c", RoomState.Working)
        val waits = room("d", RoomState.NeedsYou)
        assertNull(RoomsState().mark)
        assertNull(RoomsState(open = listOf(quiet, done)).mark)
        assertEquals(RoomsMark.Working, RoomsState(open = listOf(quiet, works)).mark)
        assertEquals(RoomsMark.NeedsYou, RoomsState(open = listOf(works, quiet, waits)).mark)
        assertEquals(RoomsMark.NeedsYou, RoomsState(open = listOf(works, waits), current = waits).mark)
        assertNull(RoomsState(open = listOf(quiet), closed = listOf(waits.copy(isClosed = true))).mark)
    }

    @Test
    fun `the menu has the first ones, and always the current one and those that need the person`() {
        val rooms = List(20) { room("$it", if (it == 15) RoomState.NeedsYou else RoomState.Read) }
        val state = RoomsState(open = rooms, current = rooms[12])
        assertEquals(listOf("0", "1", "2", "3", "4", "5", "12", "15"), state.menu().map { it.id })
        assertEquals(rooms.take(4), RoomsState(open = rooms.take(4), current = rooms[0]).menu())
        assertTrue(RoomsState().menu().isEmpty())
    }

    @Test
    fun `the menu has a closed one while it is on screen`() {
        val closed = room("closed", isClosed = true)
        val state = RoomsState(open = listOf(room("a")), closed = listOf(closed), current = closed)
        assertEquals(listOf("a", "closed"), state.menu().map { it.id })
    }

    @Test
    fun `finds by all words, and nothing without words`() {
        val rooms =
            listOf(room("1", title = "Écran d’accueil"), room("2", title = "Second écran"), room("3", title = null))
        val state = RoomsState(open = rooms, closed = listOf(room("4", title = "ECRAN bleu", isClosed = true)))
        assertEquals(listOf("1", "2", "4"), state.named("ecran").map { it.id })
        assertEquals(listOf("2"), state.named(" écr  sec ").map { it.id })
        assertTrue(state.named(" ").isEmpty())
    }
}
