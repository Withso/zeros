package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.WireJson
import build.zeros.core.chat.FakeHistory
import build.zeros.core.composer.CommentSource
import build.zeros.core.composer.Draft
import build.zeros.core.composer.DraftMove
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.composer.send
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import build.zeros.core.transcripts.Handoff
import build.zeros.core.transcripts.INTRODUCTION
import build.zeros.core.transcripts.withoutHandoff
import build.zeros.core.trouble.TurnRecord
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SideChatPromptTest {
    private val start =
        "<context_handoff from=\"One\" kind=\"side_chat\">\n$INTRODUCTION\n\n" +
            "Branched from:\n> Answer\n\n# One\n\nhandoff transcript\n\n---\n\n"
    private val end = "\n</context_handoff>\n\nUser message:\n"
    private val handoff = Handoff(start + "## Assistant\n\nAnswer" + end)
    private val quote = Tile("one", TileContent.Quote("answer", "One\n💬"), TileState.Ready())
    private val limit = 256 * 1024

    private fun MessageContent.body(agent: AgentId = AgentId.Claude) =
        PromptBody("chat", "message", agent, "model", null, null, null, null, parts, 12, bubble)

    @Test
    fun `a side chat and a long review share the final request budget`() =
        runTest {
            val document = "Root" + "earlier ".repeat(500) + "Newest"
            val source = CommentSource("repo", 1, document, listOf(4, document.length - 6), bodyStart = 0)
            val comment = TileContent.Comment("id", "Writer", "Root", null, null, null, source)
            val tile = Tile("review", comment, TileState.Ready())
            val content = Draft(Words("Fix"), listOf(tile), handoff = handoff).message(null)
            val result = content.body().encodedWithHandoff(content, 4096)
            assertFalse(result.missing)
            assertTrue(result.body.encodeToByteArray().size <= 4096)
            val request = WireJson.decodeFromString<PromptBody>(result.body)
            assertEquals(PromptPart.Text(handoff.prefix + "Fix"), request.prompt.first())
            assertEquals(2, request.prompt.size)
            assertEquals(
                document,
                (
                    content.asDraft.tiles
                        .single()
                        .content as TileContent.Comment
                ).source?.document,
            )
        }

    @Test
    fun `a model retry can shorten a review without losing its private question or changing the bubble`() =
        runTest {
            val document = "Root" + "earlier ".repeat(500) + "Newest"
            val source = CommentSource("repo", 1, document, listOf(4, document.length - 6), bodyStart = 0)
            val comment = TileContent.Comment("id", "Writer", "Root", null, null, null, source)
            val tile = Tile("review", comment, TileState.Ready())
            val original = Draft(Words("Fix"), listOf(tile), handoff = handoff).message(null)
            val content = original.sideChatRetry(handoff, null, "Continue", continuing = false)
            val result = content.body().encodedWithHandoff(content, 4096)
            assertFalse(result.missing)
            assertTrue(result.body.encodeToByteArray().size <= 4096)
            val request = WireJson.decodeFromString<PromptBody>(result.body)
            assertEquals(PromptPart.Text(handoff.prefix + "Fix"), request.prompt.first())
            assertEquals("Continue", request.bubble?.displayText)
            assertNull(request.bubble?.retryText)
            assertEquals(LocalRetry("message", handoff, "Fix"), result.localRetry)
            assertEquals(tile, original.asDraft.tiles.single())
        }

    @Test
    fun `only the first recovered message takes the pending side chat history`() {
        val one = QueuedMessage("one", MessageContent("First", handoff = handoff), OPTIONS, 1)
        val two = QueuedMessage("two", MessageContent("Second"), OPTIONS, 2)
        val queue = SendQueue().with(one, SendPlace.Last).with(two, SendPlace.Last)
        val deleted = queue.afterDeletion()
        assertEquals(
            handoff.prefix,
            deleted.messages
                .first()
                .content.asDraft.handoff
                ?.prefix,
        )
        assertNull(
            deleted.messages
                .last()
                .content.asDraft.handoff,
        )
        assertNull(deleted.handoff)
    }

    @Test
    fun `the queue keeps one private copy across an edit and a restart`() =
        runTest {
            val phone = SendPhone(this)
            phone.isOnline.value = false
            val draft = Draft(Words("first"), handoff = handoff.copy(choice = OPTIONS.choice))
            val sent = draft.send()
            assertNull(sent.rest.handoff)
            val content = sent.message.message(null)
            assertFalse("context_handoff" in assertNotNull(content.draft))
            assertEquals(draft, content.asDraft)
            val saved = phone.tap { send(content, OPTIONS) } as SendResult.Saved
            phone.start()
            assertEquals(draft, phone.tap { edit(saved.id) }?.content?.asDraft)
            phone.tap { saveEdit(MessageContent("changed"), OPTIONS) }
            phone.start()
            val changed = assertNotNull(phone.tap { edit(saved.id) }).content
            assertEquals("changed", changed.text)
            assertEquals(draft.handoff, changed.asDraft.handoff)
            assertEquals(draft.handoff, changed.asDraft.followedBy(Draft(Words("more"))).handoff)
        }

    @Test
    fun `moving an edit leaves the history with just one of the next two sends after restart`() =
        runTest {
            for (sibling in listOf(false, true)) {
                val source = SendPhone(this)
                source.isOnline.value = false
                val first = Draft(Words("first"), handoff = handoff).message(null)
                val saved = source.tap { send(first, OPTIONS) } as SendResult.Saved
                if (sibling) source.type("second")
                val edit = assertNotNull(source.tap { edit(saved.id) }).content.asDraft
                val original = FakeHistory.CHAT
                val destination = original.copy(chatId = "next")
                val changed = edit.copy(words = Words("changed"), choice = OPTIONS.choice, expectedRevision = 9)
                val base = Draft(Words("independent"))
                val move = DraftMove(original, destination, { changed }, base) {}
                assertEquals(true, source.tap { moveEdit(saved.id, move) })
                assertFalse(source.state.rows.any { it.message.id == saved.id })
                source.start()
                val fields = source.saved.drafts.mapValues { WireJson.decodeFromString<Draft>(it.value) }
                assertEquals(base, fields[original])
                val restored = fields.getValue(destination)
                assertNull(restored.expectedRevision)
                assertNull(restored.revision)
                source.isOnline.value = true
                if (sibling) source.start() else source.type(base.words.text)
                val other = SendPhone(this)
                val content = restored.message(null)
                other.tap { send(content, OPTIONS) }
                // Handoff encoding runs on Dispatchers.Default, outside the virtual clock.
                for (phone in listOf(source, other)) {
                    phone.sender.state.first { state -> state.outgoing.any { it.hasArrived } }
                }
                assertEquals(
                    if (sibling) handoff.prefix + "second" else "independent",
                    source.server.items
                        .single()
                        .text,
                )
                assertEquals(
                    if (sibling) "changed" else handoff.prefix + "changed",
                    other.server.items
                        .single()
                        .text,
                )
                source.close()
                other.close()
            }
        }

    @Test
    fun `the first text part and retry match and even a tile alone has a clean bubble`() =
        runTest {
            for (words in listOf("", "What now?")) {
                val content = Draft(Words(words), listOf(quote), handoff).message(null)
                for (agent in AgentId.entries) {
                    val json = content.body(agent).encodedWithHandoff(content, limit).body
                    val body = WireJson.decodeFromString<PromptBody>(json)
                    assertEquals(handoff.prefix + words, (body.prompt.first() as PromptPart.Text).text)
                    assertEquals(content.parts.last(), body.prompt.last())
                    assertEquals(words, body.bubble?.displayText)
                    assertEquals(handoff.prefix + words, body.bubble?.retryText)
                    assertEquals(content.bubble?.segments, body.bubble?.segments)
                }
            }
        }

    @Test
    fun `both JSON copies count including escapes and the oldest text gives way to the words and files`() =
        runTest {
            val user = "💡\n\"\\\t".repeat(1_000)
            val recent = "## Assistant\n\nThe held answer"
            val older = "## User\n\n" + "💡\n\"\\\t".repeat(12_000)
            val context = Handoff(start + older + "\n\n" + recent + end)
            val content = Draft(Words(user + "end"), listOf(quote), context).message(null)
            val json = content.body().encodedWithHandoff(content, limit).body
            assertTrue(json.encodeToByteArray().size <= limit)
            val body = WireJson.decodeFromString<PromptBody>(json)
            assertEquals(content.parts.last(), body.prompt.last())
            assertEquals(content.text, body.bubble?.displayText)
            val prompt = (body.prompt.first() as PromptPart.Text).text
            assertEquals(start + recent + Handoff.OMITTED + end + content.text, prompt)
            assertEquals(prompt, body.bubble?.retryText)
            assertEquals(content.text, prompt.withoutHandoff())
        }

    @Test
    fun `a message at the limit remains intact but flags that context does not fit`() {
        val content = MessageContent("message", handoff = handoff)
        val plain = WireJson.encodeToString(content.body())
        val result = content.body().encodedWithHandoff(content, plain.encodeToByteArray().size)
        assertEquals(plain, result.body)
        assertTrue(result.missing)
    }

    @Test
    fun `a retry cannot pass its history to a neighbour moved ahead of it`() {
        val again = QueuedMessage("retry", MessageContent("Again", handoff = handoff), OPTIONS, 12)
        val other = QueuedMessage("other", MessageContent("Next"), OPTIONS, 13)
        val queue =
            SendQueue()
                .with(again.copy(isRetry = true), SendPlace.Last)
                .with(other, SendPlace.Last)
                .moved(other.id, again.id)
        assertEquals(other, queue.next(isBusy = false))
        assertNull(queue.handoff)
        assertEquals(handoff, queue[again.id]?.content?.handoff)
    }

    @Test
    fun `an attempt that may have arrived reuses its exact stored bytes after restart`() =
        runTest {
            val phone = SendPhone(this)
            val content = MessageContent("Again", handoff = handoff)
            val body = content.body().encodedWithHandoff(content, limit).body
            val message =
                QueuedMessage(
                    "message",
                    content,
                    OPTIONS,
                    12,
                    state = QueuedMessage.State.NotSent,
                    problem = SendProblem.NotReceived,
                    body = body,
                )
            val saved = SendQueue(messages = listOf(message)).changeFrom(SendQueue())
            phone.saved.saved[FakeHistory.CHAT] = FakeSavedSends.Saved(assertNotNull(saved.head), saved.messages)
            phone.start()
            phone.tap { retry(message.id) }
            assertEquals(
                body,
                phone.server.items
                    .single()
                    .body,
            )
        }

    @Test
    fun `a new attempt can give up its optional retry text before admission to the queue`() =
        runTest {
            val phone = SendPhone(this)
            phone.isOnline.value = false
            val question = "word ".repeat(18_000).trim()
            val content = MessageContent(question, bubble = PromptBubble(question, question), handoff = handoff)
            assertTrue(phone.tap { send(content, OPTIONS, isRetry = true) } is SendResult.Saved)
            val queued =
                phone.state.rows
                    .single()
                    .message.content
            val request = queued.body().encodedWithHandoff(queued, limit)
            assertTrue(request.body.encodeToByteArray().size <= limit)
            assertNotNull(request.localRetry?.handoff)
        }

    @Test
    fun `a second cut preserves the end of an already shortened answer and counts the continuation`() {
        val answer = "💡".repeat(74_000) + "Conclusion"
        val first = MessageContent("Again", handoff = Handoff(start + "## Assistant\n\n" + answer + end))
        val shortened =
            assertNotNull(
                first
                    .body()
                    .encodedWithHandoff(first, limit)
                    .localRetry
                    ?.handoff,
            )
        val next =
            first.copy(
                text = "Continue",
                handoff = shortened,
                isContinuation = true,
                bubble = PromptBubble("Again", "Continue"),
            )
        val body = next.body().encodedWithHandoff(next, limit).body
        assertTrue(body.encodeToByteArray().size <= limit)
        val decoded = WireJson.decodeFromString<PromptBody>(body)
        val prompt = (decoded.prompt.first() as PromptPart.Text).text
        assertTrue(prompt.startsWith(TurnRecord.CONTINUATION))
        assertTrue("Conclusion" in prompt)
        assertTrue(prompt.endsWith(end + "Again"))
        assertEquals("Continue", decoded.bubble?.displayText)
    }

    @Test
    fun `a long question keeps its context locally when the third copy will not fit`() {
        val words = "word ".repeat(18_000).trim()
        val content = MessageContent(words, handoff = handoff)
        val encoded = content.body().encodedWithHandoff(content, limit)
        assertTrue(encoded.body.encodeToByteArray().size <= limit)
        val prompt = WireJson.decodeFromString<PromptBody>(encoded.body)
        assertEquals(handoff.prefix + words, (prompt.prompt.first() as PromptPart.Text).text)
        assertEquals(words, prompt.bubble?.displayText)
        assertNull(prompt.bubble?.retryText)
        val retry = assertNotNull(encoded.localRetry)
        assertEquals(handoff, retry.handoff)
        assertEquals("message", retry.id)
        val queue = SendQueue(localRetry = retry).finished(retry.id)
        val saved = queue.changeFrom(SendQueue())
        val restored = SavedSendQueue(assertNotNull(saved.head), saved.messages).queue()
        assertEquals(queue, restored)
        assertEquals(setOf(retry.id), restored.sentIds)
    }
}
