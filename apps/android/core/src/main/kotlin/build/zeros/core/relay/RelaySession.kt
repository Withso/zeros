package build.zeros.core.relay

import java.nio.ByteBuffer

internal fun monotonicMillis(): Long = System.nanoTime() / 1_000_000

internal class RelayContext(
    val environment: String,
    roomId: ByteArray,
    val generation: Long,
) {
    @Transient private val room = roomId.copyOf()

    init {
        require(
            environment in setOf("dev", "staging", "alpha", "production") && room.size == 16 &&
                generation in 0..0xffffffffL,
        )
    }

    fun begin(
        responder: ByteArray,
        mono: () -> Long = ::monotonicMillis,
    ): Handshake =
        checkedRelay {
            val prefix = "zeros.remote.relay.v4\u0000$environment\u0000".encodeToByteArray()
            val prologue = prefix + room + ByteBuffer.allocate(4).putInt(generation.toInt()).array()
            Handshake(NoiseNK(responder, prologue), mono)
        }

    class Handshake(
        @Transient private val state: NoiseNK,
        private val mono: () -> Long,
    ) {
        private val started = mono()

        fun close() = state.close()

        @Transient val message = state.write(ByteArray(0))

        @Synchronized
        fun finish(response: ByteArray): RelaySession =
            checkedRelay {
                try {
                    check(mono() - started in 0 until 10_000L)
                    check(response.size == 48 && state.read(response).isEmpty())
                    state.split()
                } finally {
                    state.close()
                }
            }
    }
}

internal class RelaySession(
    binding: ByteArray,
    @Transient private val send: ByteArray,
    @Transient private val receive: ByteArray,
    private val wall: () -> Long = System::currentTimeMillis,
    private val mono: () -> Long = ::monotonicMillis,
) {
    @Transient private val digest = binding.copyOf()
    val binding: ByteArray get() = digest.copyOf()
    private val start = wall()
    private val tick = mono()
    private var closed = false
    private var sent = 0L
    private var received = 0L

    init {
        require(digest.size == 32 && send !== receive && send.size == 32 && receive.size == 32)
    }

    val active: Boolean
        @Synchronized get() {
            if (!closed &&
                (wall() - start >= DAY || mono() - tick >= DAY || sent >= LIMIT || received >= LIMIT)
            ) {
                close()
            }
            return !closed
        }

    @Synchronized
    fun seal(plain: ByteArray): ByteArray = record(true, plain)

    @Synchronized
    fun open(packet: ByteArray): ByteArray = record(false, packet)

    private fun record(
        encrypt: Boolean,
        input: ByteArray,
    ): ByteArray =
        try {
            check(active)
            check(if (encrypt) input.size <= 65519 else input.size in 16..65535)
            transform(encrypt, if (encrypt) send else receive, if (encrypt) sent++ else received++, input, ByteArray(0))
        } catch (_: Exception) {
            close()
            throw RelayFailure()
        }

    @Synchronized
    fun close() {
        closed = true
        send.fill(0)
        receive.fill(0)
    }

    private companion object {
        const val DAY = 86_400_000L
        const val LIMIT = 1L shl 31
    }
}
