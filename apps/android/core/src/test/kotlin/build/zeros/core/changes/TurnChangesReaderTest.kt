package build.zeros.core.changes

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.async
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.coroutines.CoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame

/** The ends of turns in a list that must not stop for them. */
@OptIn(ExperimentalCoroutinesApi::class)
class TurnChangesReaderTest {
    private fun payload(
        files: Int,
        status: String = "completed",
    ): String {
        val list = List(files) { """{"path":"web/part-${it % 50}/$it.ts","status":"modified","additions":1}""" }
        return """{"text":"Move them","turnSummary":{"status":"$status","files":[${list.joinToString(",")}]}}"""
    }

    private val TurnChanges?.count: Int? get() = this?.files?.files?.size

    /** Another thread that only works when it is told to. */
    private class Elsewhere : CoroutineDispatcher() {
        private val waiting = ArrayDeque<Runnable>()

        override fun dispatch(
            context: CoroutineContext,
            block: Runnable,
        ) {
            waiting += block
        }

        fun work() = generateSequence(waiting::removeFirstOrNull).forEach(Runnable::run)
    }

    @Test
    fun `an ordinary turn is there at once`() {
        val turn = TurnChangesReader().known("chat", "message", payload(files = 30))
        assertEquals(30, turn.count)
        assertEquals("chat" to "message", turn?.chatId to turn?.turnId)
    }

    @Test
    fun `a turn with thousands of files is read elsewhere and kept`() =
        runTest {
            val elsewhere = Elsewhere()
            val turns = TurnChangesReader(elsewhere)
            val payload = payload(files = 5_000)
            assertNull(turns.known("chat", "message", payload), "not where it is asked")

            val reading = backgroundScope.async { turns.read("chat", "message", payload) }
            runCurrent()
            assertFalse(reading.isCompleted)
            elsewhere.work()
            val turn = reading.await()
            assertEquals(5_000, turn.count)

            // The end of the turn comes back on the screen.
            assertSame(turn, turns.known("chat", "message", payload))
            assertSame(turn, turns.read("chat", "message", payload))
        }

    @Test
    fun `a turn that goes on is read again when it ends`() =
        runTest {
            val turns = TurnChangesReader(StandardTestDispatcher(testScheduler))
            assertNull(turns.read("chat", "message", payload(files = 5_000, status = "running")))
            val ended = payload(files = 5_000)
            assertNull(turns.known("chat", "message", ended), "another message now")
            assertEquals(5_000, turns.read("chat", "message", ended).count)
            assertEquals(1, turns.known("chat", "message", payload(files = 1)).count)
            assertNull(turns.known("chat", "other", ended))
        }
}
