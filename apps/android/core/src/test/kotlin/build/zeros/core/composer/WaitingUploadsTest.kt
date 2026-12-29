package build.zeros.core.composer

import build.zeros.core.chat.FakeHistory
import kotlinx.coroutines.Job
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class WaitingUploadsTest {
    private val waiting = WaitingUploads()
    private val chat = FakeHistory.CHAT
    private val message = WaitingMessage(chat, null)

    @Test
    fun `closing withdraws both sends but leaves an equal chat id in another workspace alone`() {
        val other = message.copy(chat = chat.copy(workspace = chat.workspace.copy(workspaceId = "other")))
        val editing = message.copy(changed = "edit")
        val first = Job()
        val second = Job()
        val third = Job()
        waiting.start(message, first)
        waiting.start(editing, second)
        waiting.start(other, third)
        assertTrue(waiting.cancel(chat))
        assertTrue(first.isCancelled && second.isCancelled)
        assertFalse(waiting.take(message, first))
        assertFalse(waiting.cancel(chat))
        assertTrue(waiting.take(other, third))
        third.complete()
    }

    @Test
    fun `a replaced upload cannot release the new send or submit twice`() {
        val first = Job()
        val second = Job()
        waiting.start(message, first)
        waiting.start(message, second)
        assertTrue(first.isCancelled)
        assertFalse(waiting.take(message, first))
        assertTrue(waiting.take(message, second))
        assertFalse(waiting.take(message, second))
        second.complete()
    }
}
