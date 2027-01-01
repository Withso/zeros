package build.zeros.session.chat

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Span
import build.zeros.core.turns.Asked
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Details
import build.zeros.core.turns.Group
import build.zeros.core.turns.Now
import build.zeros.core.turns.Said
import build.zeros.core.turns.Step
import build.zeros.core.turns.TurnEnd
import build.zeros.core.turns.Turning
import build.zeros.core.turns.Working
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ShownChatTest {
    private fun words(text: String) = Block.Paragraph(listOf(Span(text)))

    private fun list(
        size: Int,
        first: Int? = null,
    ) = Block.Items(List(size) { Item(listOf(words("entry $it"))) }, first)

    private fun said(
        vararg blocks: Block,
        id: String = "answer",
    ) = Said(id, "text", blocks.toList(), at = 0)

    private fun chat(vararg items: ChatItem) = ShownChat(ChatPage(items.toList(), startedAt = null))

    private fun paragraphs(count: Int) = Array(count) { words("paragraph $it") }

    private val ShownLine.blocks: List<Block> get() = (part?.said ?: item as Said).blocks

    @Test
    fun `the list reuses other lines and follows a growing last part`() {
        val first = said(words("earlier"), id = "earlier")
        val mark = Working("mark", Now.Writing, null)

        fun page(count: Int) =
            ChatPage(
                listOf(first, said(*paragraphs(count)).copy(isBeingWritten = true), mark),
                startedAt = null,
            )
        val original = ShownChat(page(5))
        val more = ShownChat(page(6), original)
        assertSame(original.lines.first(), more.lines.first())
        assertSame(original.lines.last(), more.lines.last())
        for (count in listOf(6, 100)) {
            val shown = ShownChat(page(count), more)
            assertEquals(ShownChat(page(count)).lines, shown.lines)
            shown.lines.forEachIndexed { index, line -> assertEquals(index, shown.place(line.key)) }
        }
    }

    @Test
    fun `an answer of the usual length is one line`() {
        val answer = said(*paragraphs(10), list(10))
        assertEquals(listOf(ShownLine("answer", answer, Gap.None)), chat(answer).lines)
    }

    @Test
    fun `an answer that grows changes only its last line`() {
        val entries = List(130) { said(*paragraphs(7), list(it + 1, first = 95)) }
        val blocks = List(90) { said(*paragraphs(7), list(130, first = 95), *paragraphs(it + 1)) }
        val pages = (entries + blocks).map { chat(it).lines }
        assertTrue(pages.last().size > 5)
        for ((before, after) in pages.zipWithNext()) {
            val same = before.dropLast(1).map { it.key to it.blocks }
            assertEquals(same, after.take(same.size).map { it.key to it.blocks })
            assertEquals(before.last().key, after[same.size].key)
            assertTrue(after.size - before.size in 0..1)
        }
    }

    @Test
    fun `a person reads on in a group that has another name now`() {
        val step = Step("step 5", Step.Kind.Command, startedAt = 0)
        // One message can change several files.
        val steps = listOf(step.copy(id = "step 1"), step, step.copy(id = "step 6/0"), step.copy(id = "step 6/1"))
        val group = Group("step 1", steps, counts = emptyList())
        val chat = chat(said(id = "first"), said(id = "second"), group)
        // The space above the first line is a line of the list too.
        val saver = ReadingPlace.saver(chat)
        for ((key, place) in listOf("second" to 2, "step 1" to 3, "step 5" to 3, "step 6" to 3)) {
            assertEquals(place, saver.restore(listOf(key, 0, 40))?.list?.firstVisibleItemIndex, key)
        }
    }

    @Test
    fun `no line has much more than others`() {
        val chat = chat(said(*paragraphs(19), list(2_000), Block.Quote(paragraphs(30).toList()), *paragraphs(100)))
        for (line in chat.lines) {
            val size = line.blocks.sumOf { if (it is Block.Items) it.items.size else 1 }
            assertTrue(size in 1..40, "$size")
        }
    }

    @Test
    fun `the small print of an answer is never that of the next turn`() {
        val details = Details(0, 0, null, null, null, null, null, null)
        val finished = Turning("finished", Turning.Change.ChatFinished)
        val end = TurnEnd("end", "text", details)
        assertEquals("end", chat(said(*paragraphs(60)), end).turn(0))
        assertEquals(null, chat(said(words("Before")), finished, end).turn(0))
    }

    @Test
    fun `only the latest finished answer has buttons but a held older answer still has its details`() {
        val details = Details(0, 0, null, null, null, null, null, null)
        val earlier = TurnEnd("earlier", "First.", details)
        val latest = TurnEnd("latest", "Second.", details)
        val shown =
            chat(
                said(*paragraphs(60)),
                earlier,
                said(words("Second."), id = "second"),
                latest,
                TurnEnd("files", "", details, hasChanges = true),
                said(words("Working."), id = "interim").copy(isBeingWritten = true),
                Working("working", Now.Writing, null),
            )
        assertEquals(listOf(latest), shown.lines.map { it.item }.filterIsInstance<TurnEnd>())
        for (part in shown.message(0)) assertEquals("earlier", shown.turn(part))
        assertEquals("latest", shown.turn(shown.place("second")))
        assertEquals(null, shown.turn(shown.place("interim")))
        assertEquals(null, shown.turn(-1))
    }

    @Test
    fun `two long answers with the same id have different lines`() {
        val answer = said(*paragraphs(70))
        val keys = chat(answer, answer.copy(text = "other")).lines.map { it.key }
        assertEquals(keys.size, keys.toSet().size)
    }

    @Test
    fun `a new answer is new with all its lines, and what it gets later is not`() {
        val asked = Asked("question", "question", at = 0)
        val before = chat(asked)
        val answer = chat(asked, said(*paragraphs(700)))
        assertEquals(answer.lines.drop(1).mapTo(HashSet()) { it.key }, answer.newSince(before))
        assertEquals(emptySet(), chat(asked, said(*paragraphs(900))).newSince(answer))
    }
}
