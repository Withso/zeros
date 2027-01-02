package build.zeros.core.relay

import java.nio.ByteBuffer
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

internal fun frame(size: Int): ByteArray = ByteBuffer.allocate(size).putInt(size - 4).array()

internal fun channel(): RelaySession = RelaySession(ByteArray(32) { it.toByte() }, ByteArray(32), ByteArray(32))

class RelayStreamTest {
    private val id = RelayRecord(42uL, 1)
    private val memory = ReassemblyBudget()

    private fun stream() = RelayStream(id, channel(), memory).apply { admit() }

    @Test
    fun bothLanesOneSequenceAndBackPressure() {
        val a = stream()
        val b = stream()
        val large = frame(16 * 1024 * 1024 + 4)
        a.queue(Lane.Bulk, large)
        repeat(3) { assertTrue(b.receive(checkNotNull(a.next())) == null) }
        assertTrue(a.next() == null)
        assertTrue(b.next() == null)
        a.queue(Lane.Control, frame(9))
        assertTrue(frame(9).contentEquals(b.receive(checkNotNull(a.next()))))
        var result = b.takeBulk()
        while (result == null) {
            b.next()?.let { a.receive(it) }
            b.receive(checkNotNull(a.next()))
            result = b.takeBulk()
        }
        assertTrue(large.contentEquals(result))
        b.receive(checkNotNull(a.next(closing = true)))
        assertTrue(b.endOfInput())
    }

    @Test
    fun blockedReservationAndInterruptedClose() {
        val budget = ReassemblyBudget(70000)
        val a = stream()
        val b = RelayStream(id, channel(), budget).apply { admit() }
        val c = stream()
        val d = RelayStream(id, channel(), budget).apply { admit() }
        a.queue(Lane.Bulk, frame(70000))
        c.queue(Lane.Bulk, frame(70000))
        b.receive(checkNotNull(a.next()))
        assertTrue(b.takeBulk() == null)
        d.receive(checkNotNull(c.next()))
        d.receive(checkNotNull(c.next()))
        assertTrue(d.takeBulk() == null)
        b.receive(checkNotNull(a.next(closing = true)))
        assertFalse(b.endOfInput())
        assertTrue(frame(70000).contentEquals(d.takeBulk()))
    }

    @Test
    fun malformedReplayAndLimits() {
        val packet =
            stream().run {
                queue(Lane.Control, frame(6))
                checkNotNull(next())
            }
        assertTrue(packet.size == 296)
        for (index in 0..24) {
            val bad = packet.copyOf().apply { this[index] = this[index].inc() }
            val b = stream()
            assertTrue(runCatching { b.receive(bad) }.isFailure)
            assertTrue(runCatching { b.receive(packet) }.isFailure)
        }
        val b = stream()
        b.receive(packet)
        assertTrue(runCatching { b.receive(packet) }.isFailure)
        val raw = channel().open(packet.copyOfRange(24, packet.size))
        for (index in listOf(27, 29, 31, 35, 37, 41, 255)) {
            val altered = raw.copyOf().apply { this[index] = this[index].inc() }
            val bad = packet.copyOf(24) + channel().seal(altered)
            assertTrue(runCatching { stream().receive(bad) }.isFailure)
        }
        val before = RelayStream(id, channel(), memory)
        assertTrue(runCatching { before.queue(Lane.Control, frame(1029)) }.isFailure)
        assertTrue(runCatching { RelayStream(id, channel(), memory).queue(Lane.Bulk, frame(8)) }.isFailure)
        assertTrue(runCatching { stream().queue(Lane.Bulk, frame(16 * 1024 * 1024 + 5)) }.isFailure)
        assertTrue(runCatching { stream().queue(Lane.Control, frame(32731)) }.isFailure)
        assertTrue(runCatching { stream().receive(ByteArray(65560)) }.isFailure)
        val hello = id.handshake(ByteArray(48))
        assertTrue(runCatching { RelayRecord(42uL, 2).readHandshake(hello) }.isFailure)
    }
}
