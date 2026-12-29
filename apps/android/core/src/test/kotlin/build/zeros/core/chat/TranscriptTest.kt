package build.zeros.core.chat

import build.zeros.core.chat.FakeHistory.Companion.message
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TranscriptTest {
    @Test
    fun `a part of it knows what began its first turn`() {
        fun row(
            index: Int,
            payload: String,
        ) = Message(index, "$index", "text", payload, 0)
        val person = """{"role":"user"}"""
        val joining = """{"role":"user","steeredTurnId":"3"}"""
        val agent = """{"role":"agent"}"""
        val opening = TurnOpening("2", "text", person, 0)
        val rows = listOf(agent, person, agent, joining, agent, person, agent)
        val whole = Transcript(1, 10, rows.mapIndexed { place, it -> row(place + 3, it) }, opening, null)

        assertEquals(whole, whole.from(3))
        assertEquals("4", whole.from(5).opening?.id)
        assertEquals("4", whole.from(7).opening?.id)
        assertEquals(null, whole.from(8).opening)
        assertEquals(listOf(8, 9), whole.from(8).messages.map { it.index })
        assertEquals(8, whole.placeOf(size = agent.length + person.length.toLong()))
        // There is always one, however long it is.
        assertEquals(9, whole.placeOf(size = 1))
    }

    private fun page(
        indices: IntRange,
        count: Int,
        revision: Long = 5,
        rows: List<Message> = indices.map { message(it) },
    ) = MessagePage(revision, count, indices.first, indices.last + 1, rows, null, null)

    private fun changes(
        count: Int,
        vararg rows: Message,
        from: Long? = 5,
        revision: Long = 6,
    ) = MessageChanges(false, revision, count, from, rows.toList(), null)

    private fun held(
        indices: IntRange,
        count: Int = indices.last + 1,
    ) = assertNotNull(Transcript.of(page(indices, count)))

    @Test
    fun `only the newest page starts a transcript`() {
        assertEquals(listOf(2, 3), held(2..3).messages.map { it.index })
        assertNull(Transcript.of(page(1..2, count = 4)), "there are newer ones")
        assertNull(Transcript.of(page(4..3, count = 4)), "a page behind the last message")
        assertTrue(assertNotNull(Transcript.of(page(0..-1, count = 0))).isComplete)
    }

    @Test
    fun `a page with a gap, a wrong place or the same message twice is not used`() {
        val rows = listOf(message(0), message(1), message(2))
        for (broken in listOf(
            listOf(rows[0], rows[2]),
            listOf(rows[1], rows[0], rows[2]),
            listOf(rows[0], rows[1].copy(id = rows[0].id), rows[2]),
            rows + message(3),
        )) {
            assertNull(Transcript.of(page(0..2, count = 3, rows = broken)))
        }
        assertNull(Transcript.of(page(0..2, count = 2)))
    }

    @Test
    fun `older pages join without a gap until the first message`() {
        val newest = held(600..699)
        assertEquals(100..599, newest.older)
        val longer = assertNotNull(newest.with(page(100..599, count = 700)))
        assertEquals(0..99, longer.older)
        val all = assertNotNull(longer.with(page(0..99, count = 700)))
        assertTrue(all.isComplete)
        assertNull(all.older)
        assertEquals((0..699).toList(), all.messages.map { it.index })
    }

    @Test
    fun `an older page that doesn't fit is not used`() {
        val newest = held(3..4)
        assertNull(newest.with(page(0..1, count = 5)), "a gap")
        assertNull(newest.with(page(1..3, count = 5)), "an overlap")
        assertNull(newest.with(page(0..2, count = 5, revision = 4)), "from before")
        val twice = listOf(message(0), message(1), message(4).copy(index = 2))
        assertNull(newest.with(page(0..2, count = 5, rows = twice)), "a message that is here already")
    }

    @Test
    fun `changes edit messages and add new ones, in any order`() {
        val edited = message(3).copy(payload = "{}")
        val next = assertNotNull(held(2..3).with(changes(6, message(5), edited, message(4))))
        assertEquals(6, next.revision)
        assertEquals(6, next.messageCount)
        assertEquals(listOf(message(2), edited, message(4), message(5)), next.messages)
        assertEquals(0..1, next.older)
    }

    @Test
    fun `a change of a message that isn't here yet waits for its page`() {
        val next = assertNotNull(held(2..3).with(changes(4, message(0).copy(payload = "{}"))))
        assertEquals(held(2..3).messages, next.messages)
        assertEquals(6, next.revision)
    }

    @Test
    fun `an edit of what began the turn shows, though its page isn't here`() {
        val opening = message(1).let { TurnOpening(it.id, it.kind, it.payload, it.createdAt) }
        val held = held(2..3).copy(opening = opening)
        val changes = changes(4, message(0).copy(payload = "{}"), message(1).copy(payload = "[]"))
        assertEquals(opening.copy(payload = "[]"), assertNotNull(held.with(changes)).opening)
    }

    @Test
    fun `changes that can't be right mean reading again`() {
        val held = held(2..3)
        assertNull(held.with(MessageChanges(true, 6, 4, null, null, null)))
        assertNull(held.with(changes(4, from = 4)), "since another revision")
        assertNull(held.with(changes(4, from = null)))
        assertNull(held.with(changes(4, revision = 4)), "older than what is here")
        assertNull(held.with(changes(3)), "messages went")
        assertNull(held.with(changes(6, message(5))), "a gap")
        assertNull(held.with(changes(5)), "a message is missing")
        assertNull(held.with(changes(4, message(3, "other"))), "another message in its place")
        assertNull(held.with(changes(5, message(3).copy(index = 4))), "a message that moved")
    }

    @Test
    fun `an empty session gets its first messages`() {
        val empty = assertNotNull(Transcript.of(page(0..-1, count = 0)))
        assertNull(empty.older)
        val next = assertNotNull(empty.with(changes(2, message(0), message(1))))
        assertEquals(2, next.messages.size)
        assertTrue(next.isComplete)
        assertFalse(held(1..1).isComplete)
    }
}
