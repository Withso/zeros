package build.zeros.core.trouble

import build.zeros.core.ServerValue
import build.zeros.core.trouble.TroubledChat.Companion.chat
import build.zeros.core.trouble.TroubledChat.Companion.end
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class StoppedTest {
    private val cancelled = end("u7", TurnEnd.State.Cancelled)
    private val person = cancelled.copy(cancelCause = ServerValue.Known(TurnEnd.CancelCause.Person))

    private fun stopped(
        end: TurnEnd?,
        status: String = "cancelled",
        stopReason: String? = "cancelled",
        here: Set<String> = emptySet(),
    ): Stopped? {
        val turn = TurnRecord.latest(chat { prompt("u7", status, stopReason) }.transcript)
        return Stopped.of(assertNotNull(turn), end, here)
    }

    @Test
    fun `a Stop of this phone is told from one that came from somewhere else`() {
        assertEquals(Stopped.Here, stopped(person, here = setOf("u7")))
        assertEquals(Stopped.By("other"), stopped(person.copy(stoppedByUserId = "other"), here = setOf("u7")))
        assertEquals(Stopped.Elsewhere, stopped(person, here = setOf("u6")))
        assertEquals(Stopped.Elsewhere, stopped(cancelled), "without a cause it was a Stop")
        assertEquals(Stopped.Elsewhere, stopped(person, "running", null), "the transcript is behind")
    }

    @Test
    fun `without a cause nobody is named`() {
        assertEquals(Stopped.Unknown, stopped(null))
        assertEquals(Stopped.Here, stopped(null, here = setOf("u7")))
        assertEquals(Stopped.Unknown, stopped(end("u7", TurnEnd.State.Interrupted)))
        assertEquals(Stopped.Unknown, stopped(null, "completed", "cancelled"))
    }

    @Test
    fun `what the server ended by itself is no Stop`() {
        for (cause in listOf(TurnEnd.CancelCause.Sleep, TurnEnd.CancelCause.SilentMachine)) {
            assertNull(stopped(cancelled.copy(cancelCause = ServerValue.Known(cause))))
        }
        assertNull(stopped(cancelled.copy(cancelCause = ServerValue.Unknown("moved"))))
        assertNull(stopped(cancelled.copy(startFailed = true)))
    }

    @Test
    fun `a turn that ended otherwise was not stopped`() {
        assertNull(stopped(null, "completed", "end_turn", here = setOf("u7")))
        assertNull(stopped(end("u7", TurnEnd.State.Completed), "completed", "end_turn", here = setOf("u7")))
        assertNull(stopped(null, "failed", null))
        assertNull(stopped(null, "running", null))
    }
}
