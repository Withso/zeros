package build.zeros.core.changes

import build.zeros.core.chat.Message
import build.zeros.core.chat.Transcript
import build.zeros.core.chat.TurnOpening
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChangedLine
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
    fun theWideReaderKeepsTheRecordedHunksAndLineNumbers() {
        val change =
            Box.Change(
                "file.kt",
                listOf(
                    ChangedLine(3, "old", ChangedLine.Kind.Removed),
                    ChangedLine(3, "new", ChangedLine.Kind.Added),
                    ChangedLine(null, "", ChangedLine.Kind.Gap),
                    ChangedLine(24, "unchanged"),
                    ChangedLine(null, "", ChangedLine.Kind.Gap),
                    ChangedLine(null, "unknown"),
                ),
            )
        assertEquals(
            listOf(
                FileRow.Line(LineKind.Removed, 3, "old"),
                FileRow.Line(LineKind.Added, 3, "new"),
                FileRow.Gap(20),
                FileRow.Line(LineKind.Same, 24, "unchanged"),
                FileRow.Gap(0),
                FileRow.Line(LineKind.Same, 0, "unknown"),
            ),
            change.content().rows,
        )
    }

    @Test
    fun theLatestTurnUsesItsOpeningEvenWhenTheLoadedPartStartsWithASteer() =
        runTest {
            val changes = ChangesPhone(this).changes()
            changes.open()
            runCurrent()
            val steer = Message(1, "steer", "text", """{"role":"user","steeredTurnId":"first"}""", 2)
            val opening = TurnOpening("first", "text", payload(3), 1)
            val part = Transcript(1, 2, listOf(steer), opening, null)
            changes.latest("chat", part)
            changes.compare(Comparison.ThisTurn)
            runCurrent()
            assertEquals(
                3,
                changes.state.value.files
                    ?.files
                    ?.size,
            )
            val next = Message(2, "second", "text", """{"role":"user"}""", 3)
            changes.latest("chat", part.copy(messageCount = 3, messages = listOf(steer, next)))
            assertFalse(Comparison.ThisTurn in changes.state.value.comparisons)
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
