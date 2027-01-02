package build.zeros.core.relay

import build.zeros.core.auth.DeviceSigner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import java.nio.ByteBuffer

internal class RelayChannel private constructor(
    private val session: RelaySession,
    private val admission: RelayAdmission,
    private val stream: RelayStream,
    private val signer: DeviceSigner,
    private val pin: RelayPin,
    private val wall: () -> Long,
) {
    class Start(
        private val record: RelayRecord,
        private val certificate: RelayCertificate,
        private val pass: RelayPass,
        private val signer: DeviceSigner,
        private val memory: ReassemblyBudget,
        private val wall: () -> Long = System::currentTimeMillis,
        private val mono: () -> Long = ::monotonicMillis,
    ) {
        private val handshake = certificate.begin(wall(), mono)

        @Transient val message = record.handshake(handshake.message)

        suspend fun finish(response: ByteArray): RelayChannel {
            val session =
                try {
                    handshake.finish(record.readHandshake(response))
                } finally {
                    handshake.close()
                }
            val admission = RelayAdmission(session, certificate, pass, signer, wall, mono)
            val stream = RelayStream(record, session, memory)
            val channel = RelayChannel(session, admission, stream, signer, certificate.pin, wall)
            channel.operation { channel.sendControl(admission.introduce()) }
            return channel
        }
    }

    private val lock = Mutex()
    private val urgent = mutableSetOf<String>()
    private var challenge = true
    var result: RelayResult? = null
        private set
    val active: Boolean get() = session.active

    private suspend fun authorize() {
        check(session.active)
        check(encoded(signer.publicKey()) == pin.controllerKey && session.active)
        val welcome = result as? RelayResult.Welcome
        welcome?.expiresAt?.let { check(wall() < it) }
    }

    private suspend fun <T> operation(block: suspend () -> T): T =
        lock.withLock {
            try {
                authorize()
                val output = block()
                if (session.active) authorize() else stream.abort()
                output
            } catch (failure: Exception) {
                stream.abort()
                if (failure is CancellationException) throw failure
                throw RelayFailure()
            }
        }

    private fun sendControl(bytes: ByteArray) {
        stream.queue(
            Lane.Control,
            ByteBuffer
                .allocate(bytes.size + 4)
                .putInt(bytes.size)
                .put(bytes)
                .array(),
        )
    }

    suspend fun next(closing: Boolean = false): ByteArray? = operation { stream.next(closing) }

    suspend fun queue(frame: ByteArray) =
        operation {
            check(result is RelayResult.Welcome)
            val bytes = frame.copyOf()
            val input = decode(bytes, Lane.Bulk)
            val type = input.text("type")
            val cancel = type == "operate" && (input["request"] as? JsonObject)?.text("operation") == "AGENT_CANCEL"
            if (type == "answer" || cancel) {
                check(urgent.size < 256 && urgent.add(input.text("id")))
                stream.queue(Lane.Control, bytes)
            } else {
                stream.queue(Lane.Bulk, bytes)
            }
        }

    suspend fun receive(packet: ByteArray): ByteArray? =
        operation {
            val frame = stream.receive(packet) ?: return@operation null
            val input = decode(frame, Lane.Control)
            when {
                challenge -> {
                    challenge = false
                    sendControl(admission.answer(input))
                }

                result == null || "body" in input || "signature" in input -> {
                    val reply = admission.verify(input)
                    result = reply
                    if (reply is RelayResult.Welcome && session.active) stream.admit() else stream.abort()
                }

                input.text("type") == "prompt-pending" -> {
                    input.fields("type")
                }

                else -> {
                    check(input.text("type") == "result" && urgent.remove(input.text("id")))
                    return@operation frame
                }
            }
            null
        }

    suspend fun takeBulk(): ByteArray? =
        operation {
            check(result is RelayResult.Welcome)
            val frame = stream.takeBulk() ?: return@operation null
            val input = decode(frame, Lane.Bulk)
            when (input.text("type")) {
                "result" -> check(input.text("id") !in urgent)
                "event", "grant", "access", "handout", "preview" -> Unit
                else -> throw RelayFailure()
            }
            frame
        }

    suspend fun endOfInput(): Boolean = lock.withLock { stream.endOfInput() }

    private fun decode(
        frame: ByteArray,
        lane: Lane,
    ): JsonObject {
        check(frame.size in 5..RelayRecord.MAX_FRAME && ByteBuffer.wrap(frame).int == frame.size - 4)
        val limit = if (lane == Lane.Control) lane.body else RelayRecord.MAX_FRAME
        return parseObject(frame.copyOfRange(4, frame.size), limit - 4)
    }
}
