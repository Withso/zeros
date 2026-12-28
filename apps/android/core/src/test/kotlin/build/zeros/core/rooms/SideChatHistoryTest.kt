package build.zeros.core.rooms

import build.zeros.core.above.SentBefore
import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.send.asDraft
import build.zeros.core.transcripts.TranscriptEntry
import build.zeros.core.transcripts.TranscriptRows
import build.zeros.core.trouble.TurnRecord
import build.zeros.core.turns.ChatReader
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull

internal const val SIDE_PREFIX =
    "<context_handoff from=\"One\" kind=\"side_chat\">\n" +
        "This is a side chat branched from another conversation at the message quoted below. " +
        "The transcript is that conversation up to and including the message, for context only; " +
        "it is not a new request. Answer the user message that follows it.\n\nBranched from:\n> Quote\n\n" +
        "# One\n\nhandoff transcript\n\n---\n\n## User\n\nPrevious\n</context_handoff>\n\nUser message:\n"

class SideChatHistoryTest {
    private val prefix =
        "<context_handoff from=\"One\" kind=\"side_chat\">\nPrevious\n</context_handoff>\n\nUser message:\n"

    private fun message(
        text: String,
        retry: String? = null,
        role: String = "user",
    ): Message {
        val fields =
            buildJsonObject {
                put("kind", "text")
                put("id", "one")
                put("createdAt", 1)
                put("role", role)
                put("text", text)
                if (retry != null) put("retryText", retry)
            }
        return Message(0, "one", "text", fields.toString(), 1)
    }

    @Test
    fun `lists and copied transcripts omit context even when it was stored in text`() {
        val row = message(SIDE_PREFIX + "Visible")
        assertEquals("Visible", RoomLine.of(1, listOf(row)).live)
        assertEquals("Visible", row.written?.text)
        assertEquals("Visible", (TranscriptRows.entry(row) as TranscriptEntry.Text).text)
        val asked = assertNotNull(ChatReader().read(Transcript(1, 1, listOf(row), null, null)).asked("one"))
        assertEquals("Visible", asked.text)
        assertEquals("Visible", asked.asDraft.words.text)
    }

    @Test
    fun `a retry from another client keeps the private prompt out of the queue and the field`() {
        val previous = SentBefore(message("Visible", retry = prefix + "Visible"))
        assertEquals("Visible", previous.text)
        val content = assertNotNull(previous.content)
        assertEquals("Visible", content.text)
        assertEquals("Visible", content.asDraft.words.text)
    }

    @Test
    fun `a continuation from the Mac keeps its original request private on another retry`() {
        val retry = TurnRecord.CONTINUATION + SIDE_PREFIX + "Inspect /folder/file"
        val previous = SentBefore(message("Continue", retry))
        val content = assertNotNull(previous.content)
        assertEquals("Continue", previous.text)
        assertEquals("Continue", content.asDraft.words.text)
        assertEquals("Inspect /folder/file", content.bubble?.retryText)
        assertEquals(SIDE_PREFIX, content.handoff?.prefix)
        assertEquals(true, content.isContinuation)
    }

    @Test
    fun `identical display and retry copies keep a pasted handoff visible`() {
        val words = SIDE_PREFIX + "Example"
        val content = assertNotNull(SentBefore(message(words, words)).content)
        assertEquals(words, content.asDraft.words.text)
        assertEquals(null, content.handoff)
    }

    @Test
    fun `an example in an answer or an ordinary message stays intact`() {
        for (row in listOf(
            message(prefix, role = "agent"),
            message("Example $prefix"),
            message(prefix + "Example"),
            message("<context_handoff>"),
        )) {
            val text = (TranscriptRows.entry(row) as TranscriptEntry.Text).text
            assertEquals(fields(row.payload)?.text("text"), text)
        }
    }
}
