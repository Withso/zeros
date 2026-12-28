package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.WireJson
import build.zeros.core.asks.FollowUp
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.pulls.AgentJob
import build.zeros.core.turns.Asked
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What the message field holds becomes a message and comes back. */
class FieldMessagesTest {
    private val picture =
        Tile(
            "one",
            TileContent.File("Screenshot.png", "image/png", 1_000, place = "/phone/one"),
            TileState.Ready(PATH, "/work/zeros/$PATH"),
        )
    private val quote = Tile("two", TileContent.Quote("m1", "It is already in the app."), TileState.Ready())

    private fun draft(vararg tiles: Tile) = Draft(Words("Like this"), tiles.asList())

    @Test
    fun `the saved message distinguishes no choice from turning Fast off`() {
        val old = """{"agent":"claude"}"""
        val options = WireJson.decodeFromString<SendOptions>(old)
        assertNull(options.speed)
        assertEquals(old, WireJson.encodeToString(options))
        for (speed in PromptSpeed.entries) {
            val queued = QueuedMessage("one", MessageContent("hello"), SendOptions(AgentId.Claude, speed = speed), 1)
            val saved = WireJson.encodeToString(queued)
            assertEquals(speed, WireJson.decodeFromString<QueuedMessage>(saved).options.speed)
        }
    }

    @Test
    fun aSavedQueueBeforeSpeedAndGuardsStillOpens() {
        val head = """{"order":["one"],"isPaused":false,"stop":null,"stoppedTurns":[],"readFrom":0}"""
        val row = """{"id":"one","content":{"text":"Keep this"},"options":{"agent":"claude"},"createdAt":1}"""
        val queue = SavedSendQueue(head, mapOf("one" to row)).queue()
        assertFalse(queue.isPaused)
        assertEquals(
            QueuedMessage("one", MessageContent("Keep this"), SendOptions(AgentId.Claude), 1),
            queue.messages.single(),
        )
    }

    @Test
    fun `a file waiting on the phone survives the saved queue with its quote`() =
        runTest {
            val pending = draft(picture.copy(state = TileState.Waiting), quote)
            val content = pending.message(null)
            assertTrue(content.waitsForFiles)
            assertEquals(null, content.answer)
            val queue = SendQueue().with(QueuedMessage("id", content, SendPhone.OPTIONS, 1), SendPlace.Last)
            val saved = queue.changeFrom(SendQueue())
            assertEquals(
                pending,
                SavedSendQueue(saved.head!!, saved.messages)
                    .queue()
                    .messages
                    .single()
                    .content.asDraft,
            )
        }

    @Test
    fun `a message that waits comes back into the field with all of its tiles`() =
        runTest {
            val draft = draft(picture, quote)
            assertEquals(draft, draft.message(checkoutPath = null).asDraft)
            // What an earlier version or another part of the app kept.
            assertEquals(Draft(Words("hello")), MessageContent("hello", draft = "{").asDraft)
        }

    @Test
    fun `what was written since stands behind what comes back`() {
        assertEquals("one\ntwo", Draft(Words("one")).followedBy(Draft(Words("two"))).words.text)
        assertEquals("one", Draft(Words("one")).followedBy(Draft()).words.text)
        assertEquals(listOf(picture, quote), draft(picture).followedBy(draft(picture, quote)).tiles)
    }

    @Test
    fun `only the words of another chat have to be read before a message goes`() =
        runTest {
            assertTrue(!draft(picture, quote).message(checkoutPath = null).waitsForFiles)
            val chat = Tile("three", TileContent.Chat("w", "c", "Older chat"), TileState.Ready())
            assertTrue(draft(chat).message(checkoutPath = null).waitsForFiles)
        }

    @Test
    fun `a file in the workspace goes into an answer, and a quote doesn't`() =
        runTest {
            val answer = assertNotNull(draft(picture).message(checkoutPath = null).answer)
            assertTrue(answer.startsWith("Like this\n\nAttached file: \"Screenshot.png\""), answer)
            assertTrue(PATH in answer)
            assertEquals("Like this", draft().message(checkoutPath = null).answer)
            assertNull(draft(quote).message(checkoutPath = null).answer)
        }

    @Test
    fun `a message of the session goes again with the same files`() =
        runTest {
            val content = draft(picture).message(checkoutPath = null)
            val asked = OutgoingMessage("m1", content, hasArrived = true).asked
            assertEquals(listOf("Screenshot.png"), asked.attachments.map { it.name })
            val again = asked.asDraft.message(checkoutPath = null)
            assertEquals(content.parts, again.parts)
            assertEquals(content.bubble, again.bubble)
            assertEquals(Draft(Words("hello")), Asked("m2", "hello", 0).asDraft)
        }

    @Test
    fun `what goes into the turn that runs can't be changed any more`() {
        val message = OutgoingMessage("m1", MessageContent("and that"), hasArrived = true)
        assertTrue(message.asked.canChange)
        assertFalse(message.copy(joinsTurn = true).asked.canChange)
    }

    @Test
    fun `what a button asks for shows its short name and says which button it was`() {
        val message = AgentJob(text = "All the steps", shown = "Create a PR", action = "create-pr").message
        assertEquals("All the steps", message.text)
        assertEquals(PromptBubble("All the steps", "Create a PR", autoAction = "create-pr"), message.bubble)
        assertNull(AgentJob("In full").message.bubble)
    }

    @Test
    fun `a plan goes to a new session as a file`() {
        val plan =
            FollowUp.NewChat(
                id = "n",
                askId = "p",
                text = "Implement this plan",
                plan = "# Plan",
                fileName = "plan.md",
            )
        val message = plan.message
        assertEquals("Implement this plan", message.words.text)
        assertEquals(TileContent.PastedText("# Plan", "plan.md"), message.tiles.single().content)
    }

    private companion object {
        const val PATH = ".context/local/attachments/one/Screenshot.png"
    }
}
