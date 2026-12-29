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
    fun `editing from a cut page requires both messages to belong to the viewer`() {
        val chat = SavedChat().apply { turn("First") { adds("Also") } }
        val page = chat.transcript(1)
        val reader = ChatReader()

        fun target(authors: Map<String, Author?>) =
            reader
                .read(page, LiveState(authors = authors, unknownWriter = Author("Unknown")))
                .items
                .filterIsInstance<Asked>()
                .single()
                .original
        val first = chat.messages.first().id
        val next = chat.messages.last().id
        assertNull(target(mapOf(first to null)))
        assertNull(target(mapOf(next to null)))
        assertNull(target(mapOf(next to null, first to Author("Writer"))))
        assertEquals("First", target(mapOf(first to null, next to null))?.text)
        assertNull(reader.read(page.copy(opening = null)).asked(next)?.original)
        assertNull(reader.read(chat.transcript()).asked(next)?.original)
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
            -- stopped Unknown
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

    @Test
    fun `a group that a page had cut is found again after the app began anew`() {
        val chat = SavedChat().apply { work() }
        val whole = ChatReader().read(chat.transcript())
        var cut = 0
        for (from in chat.messages.indices) {
            // Without its helper, what that did stands in a group of the chat.
            if (chat.messages.drop(from).any { "parentToolId" in it.payload }) continue
            for (group in ChatReader().read(chat.transcript(from)).items.filterIsInstance<Group>()) {
                if (whole.items.any { it.id == group.id }) continue
                val found = assertNotNull(whole.group(group.id), "from $from")
                assertTrue(found.steps.map { it.id }.containsAll(group.steps.map { it.id }))
                cut++
            }
        }
        assertTrue(cut > 0)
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
    fun `while words grow the rest of the page stays the same`() {
        val chat = SavedChat()
        repeat(499) { chat.turn("question $it") { says("answer $it") } }
        chat.turn("one more", "running") { says("The first", id = "answer") }
        val reader = ChatReader()
        val live = LiveState(isWorking = true)
        val first = reader.read(chat.transcript(), live)
        chat.says("The first words", id = "answer")
        val next = reader.read(chat.transcript(), live)
        assertEquals(ChatReader().read(chat.transcript(), live), next)
        assertEquals("The first words", next.said("answer")?.text)
        first.items.forEachIndexed { index, item ->
            if (item.id != "answer") assertSame(item, next.items[index])
        }
        assertEquals(ChatReader().read(chat.transcript()), reader.read(chat.transcript()))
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
    fun `a chat four times as long takes about four times as long`() {
        // The best of several, compared with each other, says the same on a slow or busy machine.
        fun best(size: Int): Long {
            val chat = SavedChat().apply { while (messages.size < size) work() }.transcript()
            return (1..5).minOf { measureNanoTime { ChatReader().read(chat) } }
        }
        val short = best(1_250)
        val long = best(5_000)
        assertTrue(long < short * 12, "it took ${long / short} times as long")
    }
}
