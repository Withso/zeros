package build.zeros.core.send

import build.zeros.core.transcripts.INTRODUCTION
import build.zeros.core.AgentId
import build.zeros.core.WireJson
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.composer.send
import build.zeros.core.send.SendPhone.Companion.OPTIONS
import build.zeros.core.transcripts.Handoff
import build.zeros.core.transcripts.withoutHandoff
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SideChatPromptTest {
    private val start = "<context_handoff from=\"One\" kind=\"side_chat\">\n$INTRODUCTION\n\nBranched from:\n> Answer\n\n# One\n\nhandoff transcript\n\n---\n\n"
    private val end = "\n</context_handoff>\n\nUser message:\n"
    private val handoff = Handoff(start + "## Assistant\n\nAnswer" + end)
    private val quote = Tile("one", TileContent.Quote("answer", "One\n💬"), TileState.Ready())
    private val limit = 256 * 1024

    private fun MessageContent.body(agent: AgentId = AgentId.Claude) =
        PromptBody("chat", "message", agent, "model", null, null, null, null, parts, 12, bubble)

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
    fun `the first text part and retry match and even a tile alone has a clean bubble`() =
        runTest {
            for (words in listOf("", "What now?")) {
                val content = Draft(Words(words), listOf(quote), handoff).message(null)
                for (agent in AgentId.entries) {
                    val json = content.body(agent).encodedWithHandoff(content, limit)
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
            val json = content.body().encodedWithHandoff(content, limit)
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
    fun `a message at the limit can still go when even the header has no room`() {
        val content = MessageContent("message", handoff = handoff)
        val plain = WireJson.encodeToString(content.body())
        assertEquals(plain, content.body().encodedWithHandoff(content, plain.encodeToByteArray().size))
    }
}
