package build.zeros.core.turns

import build.zeros.core.chat.Message
import kotlin.system.measureNanoTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ChatReaderTest {
    /** The ids from top to bottom. The group behind the live line stands where its own line is going to be. */
    private val ChatPage.ids: List<String>
        get() {
            val live = items.lastOrNull() as? Working ?: return items.map { it.id }
            val before = items.dropLast(1).map { it.id }
            return if (live.opens == null || live.opens in before) before else before + live.opens
        }

    @Test
    fun `a morning's work reads as it was drawn`() {
        val chat = SavedChat().apply { work() }
        val page = ChatReader().read(chat.transcript())
        assertEquals(
            """
            > The working rows still use the agent puzzle. Can you use the run stream?
            [Explored 2]
            Both places use the **same** view, so one change is enough.

            - `ActivityLead`
            - `PuzzleGlyph`
            [Edited 1, Ran 1] 1 failed
            > and make the snapshots again
            [Ran 1]
            answer: Done. Working rows now use the run stream.
            end
            > Check that Android has the same rows
            [Explored 1]
            I'll let two helpers compare them.
            helpers: Check the rows Done, Check the timing Failed
            [Ran 1]
            answer: Android has the same rows.
            end
            -- ToModel(name=Sonnet 5.6)
            > Start the preview
            -- MadeRoom
            [Ran 1]
            unreadable
            [Used 1]
            answer: The preview runs.
            end
            > Stop
            [Ran 1] 1 failed
            """.trimIndent(),
            page.items.joinToString("\n") { it.sketch() },
        )
        assertEquals(chat.messages.first().createdAt, page.startedAt)
        assertEquals(listOf("pnpm dev"), page.background.tasks.map { it.command })
        val end = page.items.filterIsInstance<TurnEnd>().first()
        assertEquals("Done. Working rows now use the run stream.", end.answer)
        assertEquals("Opus 5.6", end.details?.model)
        val lines =
            page.items
                .filterIsInstance<Helpers>()
                .flatMap { it.helpers }
                .map { it.line }
        assertEquals(
            listOf("The mark is 16 high on both.", "Couldn't find the folder").map { Helper.Line.Said(it) },
            lines,
        )
    }

    @Test
    fun `while a chat grows nothing jumps, and every id stays`() {
        val reader = ChatReader()
        var last = emptyList<String>()
        var pages = 0
        val chat =
            SavedChat { chat ->
                val page = reader.read(chat.transcript())
                val ids = page.ids
                assertEquals(ids.distinct(), ids)
                assertEquals(last, ids.take(last.size), "after ${chat.messages.last().payload}")
                val live = page.items.last() as? Working
                live?.opens?.let { assertNotNull(page.group(it)) }
                last = ids
                pages++
            }
        chat.work()
        chat.work()
        assertTrue(pages > 100)
        assertEquals(ChatReader().read(chat.transcript()).ids, last)
    }

    @Test
    fun `while older messages load in front, every id below stays`() {
        val chat = SavedChat().apply { repeat(2) { work() } }
        val whole = ChatReader().read(chat.transcript()).ids
        for (page in listOf(1, 2, 3, 5, 7, 11)) {
            val reader = ChatReader()
            var below = emptyList<String>()
            for (from in chat.messages.indices.reversed() step page) {
                // Until a helper itself is here, what it did stands in the chat.
                val first = chat.messages[from]
                if ("parentToolId" in first.payload ||
                    chat.messages.getOrNull(from - 1)?.isHelperOrPart() == true
                ) {
                    continue
                }
                val ids = reader.read(chat.transcript(from)).ids
                assertEquals(below, ids.takeLast(below.size), "from $from")
                below = ids
            }
            assertEquals(whole.size, reader.read(chat.transcript()).ids.size)
        }
    }

    private fun Message.isHelperOrPart() = "parentToolId" in payload || "\"subagent\"" in payload

    @Test
    fun `what didn't change is the same as before`() {
        val chat = SavedChat().apply { work() }
        val reader = ChatReader()
        val before = reader.read(chat.transcript())
        assertEquals(before, reader.read(chat.transcript()))

        val fresh =
            chat.transcript().let {
                it.copy(
                    messages = it.messages.map { m -> m.copy(payload = "${m.payload} ") },
                )
            }
        val same = chat.transcript().let { it.copy(messages = it.messages.map { m -> m.copy() }) }
        chat.turn("More") { says("Yes.") }
        val after = reader.read(chat.transcript())

        fun blocks(page: ChatPage) =
            page.items
                .filterIsInstance<Said>()
                .first()
                .blocks

        fun step(page: ChatPage) =
            page.items
                .filterIsInstance<Group>()
                .first()
                .steps
                .first()
        assertSame(blocks(before), blocks(after))
        assertSame(step(before), step(after))
        assertSame(step(before), step(reader.read(same)), "an equal message is the same message")
        assertEquals(step(before), step(reader.read(fresh)))
    }

    @Test
    fun `a message that changed is read again`() {
        val chat = SavedChat()
        val reader = ChatReader()
        chat.turn("go") { says("First words", id = "said") }
        assertEquals("answer: First words", reader.read(chat.transcript()).items[1].sketch())
        chat.says("Other words", id = "said")
        assertEquals("answer: Other words", reader.read(chat.transcript()).items[1].sketch())
    }

    @Test
    fun `broken messages do no harm`() {
        val payloads = listOf("", "null", "[]", "{", "7", "{\"kind\":\"tool\"}", "{\"kind\":7}", "\"text\"", "{}")
        val messages = payloads.mapIndexed { index, payload -> Message(index, "$index", "tool", payload, 1) }
        val transcript = SavedChat().transcript().copy(messageCount = messages.size, messages = messages)
        val page = ChatReader().read(transcript)
        assertTrue(page.items.isNotEmpty())
        assertNull(page.helper("0"))
        assertNull(page.group("nobody"))
    }

    @Test
    fun `a long chat is read fast, and a change in it even faster`() {
        val chat = SavedChat()
        while (chat.messages.size < 5_000) chat.work()
        val transcript = chat.transcript()
        val reader = ChatReader()
        val first = measureNanoTime { reader.read(transcript) }
        assertTrue(first < 2_000_000_000, "the first time took ${first / 1_000_000} ms")

        val changes =
            (1..30).map { round ->
                val last = transcript.messages.last { "\"agent\"" in it.payload }
                val changed = last.copy(payload = last.payload.replace("The preview", "Change $round"))
                val messages = transcript.messages.map { if (it === last) changed else it }
                measureNanoTime { reader.read(transcript.copy(messages = messages)) }
            }
        val best = changes.min()
        assertTrue(best < 20_000_000, "a change took ${best / 1_000_000} ms")
    }
}
