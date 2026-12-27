package build.zeros.core.above

import build.zeros.core.ServerValue
import build.zeros.core.WorkspaceState
import build.zeros.core.chat.HistoryState
import build.zeros.core.chat.Transcript
import build.zeros.core.send.CancelCause
import build.zeros.core.send.PromptReceipt
import build.zeros.core.send.PromptState
import build.zeros.core.send.PromptStatus
import build.zeros.core.trouble.TroubledChat.Companion.chat
import build.zeros.core.trouble.TurnEnd
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals

/** Which of the server's words about messages count for the session on screen. */
class TurnEndsTest {
    private fun status(
        id: String,
        sequence: Long,
        epoch: Long = 0,
        state: ServerValue<PromptState> = ServerValue.Known(PromptState.Queued),
        cause: ServerValue<CancelCause>? = null,
        startFailed: Boolean? = null,
        begun: Boolean? = null,
    ) = PromptStatus(
        PromptReceipt("w", "c", id, sequence, epoch, ServerValue.Known(WorkspaceState.Running)),
        state,
        cancelRequested = false,
        startFailed,
        cause,
        begun,
    )

    private val transcript =
        chat {
            prompt("u1")
            prompt("u2")
        }.transcript

    private fun ids(
        statuses: List<PromptStatus>,
        transcript: Transcript? = this.transcript,
        turnId: String? = "u2",
        asked: String? = "u2",
        own: Set<String> = emptySet(),
    ) = TurnEnds(statuses, asked).of(transcript, turnId, own).map { it.messageId }

    @Test
    fun `what the session has counts, and what was sent after all of that`() {
        val statuses = listOf(status("later", 4), status("never", 2), status("u2", 3), status("u1", 1))
        assertEquals(listOf("u1", "u2", "later"), ids(statuses))
        assertEquals(listOf("u1", "u2"), ids(statuses, own = setOf("later", "u2")))
    }

    @Test
    fun `a later one doesn't count once the session went on`() {
        assertEquals(listOf("u2"), ids(listOf(status("u2", 1), status("later", 2)), asked = "u1"))
    }

    @Test
    fun `what was sent before the session was cut is no part of it`() {
        val cut = transcript.copy(historyState = HistoryState(1, beforeEpoch = "2"))
        assertEquals(listOf("u2"), ids(listOf(status("u1", 1, epoch = 1), status("u2", 2, epoch = 2)), cut))
        val odd = transcript.copy(historyState = HistoryState(1, beforeEpoch = "x"))
        assertEquals(listOf("u1"), ids(listOf(status("u1", 1)), odd))
    }

    @Test
    fun `without a transcript the last one counts`() {
        assertEquals(listOf("a"), ids(listOf(status("a", 1)), transcript = null, turnId = null, asked = null))
        val opening = chat { prompt("u1").answer() }.withoutOpening
        assertEquals(listOf("u1"), ids(listOf(status("u1", 1)), opening, asked = null))
    }

    @Test
    fun `it says when the server took the message`() {
        fun end(time: String?): Instant? {
            val status = status("u1", 1).let { it.copy(receipt = it.receipt.copy(acceptedAt = time)) }
            return TurnEnds(listOf(status)).of(transcript, "u1", emptySet()).single().acceptedAt
        }
        assertEquals(Instant.parse("2026-12-26T14:00:00Z"), end("2026-12-26T14:00:00.000Z"))
        assertEquals(listOf(null, null), listOf(end(null), end("soon")))
    }

    @Test
    fun `every word of the server keeps its meaning`() {
        fun end(status: PromptStatus) = TurnEnds(listOf(status)).of(transcript, "u1", emptySet()).single()
        for (state in PromptState.entries) {
            assertEquals(
                state.name,
                (end(status("u1", 1, state = ServerValue.Known(state))).state as ServerValue.Known).value.name,
            )
        }
        val unknown = end(status("u1", 1, state = ServerValue.Unknown("new"), cause = ServerValue.Unknown("other")))
        assertEquals(TurnEnd("u1", ServerValue.Unknown("new"), cancelCause = ServerValue.Unknown("other")), unknown)
        val causes = CancelCause.entries.map { end(status("u1", 1, cause = ServerValue.Known(it))).cancelCause }
        assertEquals(TurnEnd.CancelCause.entries.map { ServerValue.Known(it) }, causes)
        val all = end(status("u1", 1, startFailed = true, begun = true))
        assertEquals(true to true, all.startFailed to all.begun)
    }
}
