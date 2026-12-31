package build.zeros.core.transcripts

import build.zeros.core.composer.AgentChoice
import build.zeros.core.turns.Asked
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Said
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SideChatTest {
    private val question = Asked("first", "Why?", 1)
    private val answer = Said("held", "One\n\n\nTwo", emptyList(), 2, isAnswer = true)
    private val choice = AgentChoice("codex", "model", "high", "plan")

    @Test
    fun `a long unanswered question keeps its author and hides earlier context when continued`() =
        runTest {
            val text = "x".repeat(598) + "🌱" + "x".repeat(4096) + "🌱" + "y".repeat(128 * 1024 - 5) + "end!"
            val failed = question.copy(text = text, handoff = Handoff("private earlier history"))
            val page = ChatPage(listOf(answer, failed), null)
            val prefix = assertNotNull(page.continueChat("Review", choice, hasOlder = true)).prefix
            assertTrue("## User\n\n…y" in prefix)
            assertTrue("end!" in prefix)
            assertTrue(Handoff.OMITTED in prefix)
            assertFalse("## Assistant" in prefix)
            assertFalse("private earlier history" in prefix)
            assertEquals(prefix, prefix.encodeToByteArray().decodeToString())
            assertEquals("Continue", (prefix + "Continue").withoutHandoff())
        }

    @Test
    fun `a side chat of a side chat stops at the held message and quotes only visible conversation`() =
        runTest {
            val previous = question.copy(handoff = Handoff("an earlier transcript"))
            val later = answer.copy(id = "last", text = "After")
            val page = ChatPage(listOf(previous, answer, later), null)
            val handoff = assertNotNull(page.sideChat(answer.id, "A \"title\"", choice, hasOlder = true))
            assertEquals(choice, handoff.choice)
            assertEquals(
                "<context_handoff from=\"A 'title'\" kind=\"side_chat\">\n" +
                    "This is a side chat branched from another conversation at the message quoted below. " +
                    "The transcript is that conversation up to and including the message, for context only; " +
                    "it is not a new request. Answer the user message that follows it.\n\n" +
                    "Branched from:\n> One\n> \n> Two\n\n# A \"title\"\n\nhandoff transcript\n\n---\n\n" +
                    "## User\n\nWhy?\n\n## Assistant\n\nOne\n\n\nTwo\n\n" +
                    "Earlier messages were omitted because the conversation exceeded the transcript read limit.\n" +
                    "</context_handoff>\n\nUser message:\n",
                handoff.prefix,
            )
            assertEquals("New", (handoff.prefix + "New").withoutHandoff())
        }

    @Test
    fun `a vanished answer or one still being written cannot start a chat`() =
        runTest {
            for (item in listOf(question, answer.copy(isAnswer = false), answer.copy(isBeingWritten = true))) {
                val page = ChatPage(listOf(item), 1)
                assertNull(page.sideChat(answer.id, "Title", choice, hasOlder = false))
            }
        }

    @Test
    fun `the page of a thousand messages is read away from the caller`() =
        runTest {
            val caller = Thread.currentThread()
            val items =
                object : AbstractList<ChatItem>() {
                    override val size = 1_000

                    override fun get(index: Int): ChatItem {
                        assertFalse(caller === Thread.currentThread())
                        return if (index == size - 1) answer else question.copy(id = "$index", text = "Message $index.")
                    }
                }
            val page = ChatPage(items, 1)
            val handoff = assertNotNull(page.sideChat(answer.id, "Title", null, hasOlder = false))
            assertTrue("Message 0." in handoff.prefix)
            assertTrue("Message 998." in handoff.prefix)
            assertFalse(Handoff.OMITTED in handoff.prefix)
        }
}
