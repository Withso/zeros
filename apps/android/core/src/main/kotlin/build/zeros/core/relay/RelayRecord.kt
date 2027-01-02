package build.zeros.core.relay

import java.nio.ByteBuffer

internal enum class Lane(
    val body: Int,
    val window: Int,
    val threshold: Int,
) {
    Bulk(65481, 262144, 65536),
    Control(32730, 65536, 16384),
    ;

    fun wireSize(length: Int): Int {
        check(length in 0..body)
        var padded = 256
        while (padded < length + 38) padded *= 2
        return minOf(padded, body + 38) + 40
    }
}

internal enum class Kind { Handshake, Data, Credit, Close }

internal class Part(
    val kind: Kind,
    val lane: Lane,
    val grant: Long = 0,
    val seq: Long = 0,
    val index: Int = 0,
    val total: Int = 0,
    @Transient val bytes: ByteArray = ByteArray(0),
) {
    val count = (total + lane.body - 1) / lane.body
}

internal class RelayRecord(
    private val streamId: ULong,
    private val generation: Long,
) {
    init {
        require(generation in 0..0xffffffffL)
    }

    private fun header(
        kind: Kind,
        lane: Lane,
        grant: Long,
    ): ByteArray =
        ByteBuffer
            .allocate(24)
            .put(4)
            .put(kind.ordinal.toByte())
            .put(lane.ordinal.toByte())
            .put(0)
            .putLong(streamId.toLong())
            .putInt(generation.toInt())
            .putInt(grant.toInt())
            .array()

    fun handshake(message: ByteArray): ByteArray =
        checkedRelay {
            check(message.size == 48)
            header(Kind.Handshake, Lane.Control, 0) + message
        }

    fun readHandshake(packet: ByteArray): ByteArray =
        checkedRelay {
            check(packet.size == 72 && header(Kind.Handshake, Lane.Control, 0).contentEquals(packet.copyOf(24)))
            packet.copyOfRange(24, 72)
        }

    fun seal(
        session: RelaySession,
        part: Part,
    ): ByteArray {
        val clear = header(part.kind, part.lane, part.grant)
        val plain = ByteBuffer.allocate(part.lane.wireSize(part.bytes.size) - 40)
        plain
            .put(clear)
            .putInt(part.seq.toInt())
            .putShort(part.index.toShort())
            .putShort(part.count.toShort())
            .putInt(part.total)
            .putShort((plain.capacity() - 38 - part.bytes.size).toShort())
            .put(part.bytes)
        return clear + session.seal(plain.array())
    }

    fun open(
        session: RelaySession,
        packet: ByteArray,
    ): Part {
        check(packet.size in 296..65559)
        val plain = session.open(packet.copyOfRange(24, packet.size))
        val fields = ByteBuffer.wrap(plain)
        val kind = Kind.entries[plain[1].toInt()]
        check(kind != Kind.Handshake)
        val lane = Lane.entries[plain[2].toInt()]
        val grant = fields.getInt(16).toUInt().toLong()
        val clear = header(kind, lane, grant)
        check(clear.indices.all { clear[it] == packet[it] && clear[it] == plain[it] })
        val end = plain.size - fields.getShort(36).toUShort().toInt()
        check(end >= 38 && (end until plain.size).all { plain[it] == 0.toByte() })
        check(packet.size == lane.wireSize(end - 38))
        val seq = fields.getInt(24).toUInt().toLong()
        val index = fields.getShort(28).toUShort().toInt()
        val count = fields.getShort(30).toUShort().toInt()
        val total = fields.getInt(32)
        val part = Part(kind, lane, grant, seq, index, total, plain.copyOfRange(38, end))
        if (kind == Kind.Data) {
            check(total in 5..MAX_FRAME && count == part.count && index < count)
            check(part.bytes.size == minOf(total - index * lane.body, lane.body))
            if (index == 0) check(fields.getInt(38) == total - 4)
        } else {
            check(seq == 0L && index == 0 && count == 0 && total == 0 && end == 38)
            check(if (kind == Kind.Credit) grant > 0 else lane == Lane.Control && grant == 0L)
        }
        return part
    }

    companion object {
        const val MAX_FRAME = 16 * 1024 * 1024 + 4
    }
}
