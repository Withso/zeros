package build.zeros.core.relay

import java.nio.ByteBuffer

internal class ReassemblyBudget(
    private var available: Int = 64 * 1024 * 1024,
) {
    @Synchronized
    fun reserve(size: Int): Boolean {
        if (size > available) return false
        available -= size
        return true
    }

    @Synchronized
    fun release(size: Int) {
        available += size
    }
}

internal class RelayStream(
    private val record: RelayRecord,
    private val session: RelaySession,
    private val memory: ReassemblyBudget,
) {
    private class Channel(
        val lane: Lane,
    ) {
        var send = lane.window
        var receive = lane.window
        var pending = 0
        var outgoing: ByteArray? = null
        var index = 0
        var sent = 0L
        var received = 0L

        fun grant(): Long {
            receive += pending
            return pending.toLong().also { pending = 0 }
        }
    }

    private val control = Channel(Lane.Control)
    private val bulk = Channel(Lane.Bulk)
    private val incoming = ArrayDeque<Part>()
    private var partial: ByteArray? = null
    private var nextIndex = 0
    private var admitted = false
    private var peerClosed = false

    private inline fun <T> operation(block: () -> T): T =
        try {
            check(session.active)
            block()
        } catch (_: Exception) {
            abort()
            throw RelayFailure()
        }

    private fun channel(lane: Lane) = if (lane == Lane.Control) control else bulk

    @Synchronized
    fun admit() =
        operation {
            check(!admitted)
            admitted = true
        }

    @Synchronized
    fun queue(
        lane: Lane,
        frame: ByteArray,
    ) = operation {
        val channel = channel(lane)
        check(channel.outgoing == null)
        check(admitted || (lane == Lane.Control && frame.size <= 1028))
        check(frame.size in 5..if (lane == Lane.Control) lane.body else RelayRecord.MAX_FRAME)
        check(ByteBuffer.wrap(frame).int == frame.size - 4)
        channel.outgoing = frame.copyOf()
    }

    val controlQueued: Boolean
        @Synchronized get() = control.outgoing != null

    private fun data(channel: Channel): ByteArray? {
        val frame = channel.outgoing ?: return null
        val lane = channel.lane
        val offset = channel.index * lane.body
        val length = minOf(frame.size - offset, lane.body)
        val cost = lane.wireSize(length)
        if (cost > channel.send) return null
        val part =
            Part(
                Kind.Data,
                lane,
                channel.grant(),
                channel.sent,
                channel.index,
                frame.size,
                frame.copyOfRange(
                    offset,
                    offset + length,
                ),
            )
        channel.send -= cost
        if (++channel.index == part.count) {
            channel.outgoing = null
            channel.index = 0
            channel.sent++
        }
        return record.seal(session, part)
    }

    @Synchronized
    fun next(closing: Boolean = false): ByteArray? =
        operation {
            if (closing && control.send >= Lane.Control.wireSize(0)) {
                val packet = record.seal(session, Part(Kind.Close, Lane.Control))
                abort()
                return@operation packet
            }
            if (!closing) data(control)?.let { return@operation it }
            for (channel in listOf(control, bulk)) {
                if (channel.pending >= channel.lane.threshold) {
                    return@operation record.seal(session, Part(Kind.Credit, channel.lane, channel.grant()))
                }
            }
            if (closing) null else data(bulk)
        }

    @Synchronized
    fun receive(packet: ByteArray): ByteArray? =
        operation {
            val part = record.open(session, packet)
            val channel = channel(part.lane)
            check(channel.send + part.grant <= part.lane.window)
            channel.send += part.grant.toInt()
            if (part.kind == Kind.Credit) return@operation null
            check(channel.receive >= packet.size)
            channel.receive -= packet.size
            if (part.kind == Kind.Close) {
                peerClosed = incoming.isEmpty() && partial == null
                abort()
                return@operation null
            }
            if (part.lane == Lane.Control) {
                check(part.seq == channel.received++ && part.count == 1)
                channel.pending += packet.size
                return@operation part.bytes
            }
            check(admitted)
            incoming.addLast(part)
            null
        }

    @Synchronized
    fun takeBulk(): ByteArray? =
        operation {
            while (incoming.isNotEmpty()) {
                val part = incoming.first()
                check(part.seq == bulk.received && part.index == nextIndex)
                if (partial == null) {
                    if (!memory.reserve(part.total)) return@operation null
                    partial = ByteArray(part.total)
                }
                val frame = checkNotNull(partial)
                check(frame.size == part.total)
                part.bytes.copyInto(frame, part.index * Lane.Bulk.body)
                incoming.removeFirst()
                bulk.pending += Lane.Bulk.wireSize(part.bytes.size)
                if (++nextIndex == part.count) {
                    partial = null
                    nextIndex = 0
                    bulk.received++
                    memory.release(frame.size)
                    return@operation frame
                }
            }
            null
        }

    @Synchronized
    fun abort() {
        session.close()
        partial?.let { memory.release(it.size) }
        partial = null
        incoming.clear()
        control.outgoing = null
        bulk.outgoing = null
    }

    @Synchronized
    fun endOfInput(): Boolean {
        abort()
        return peerClosed
    }
}
