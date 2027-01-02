package build.zeros.core.relay

import com.google.crypto.tink.subtle.Ed25519Verify
import kotlinx.serialization.json.JsonObject
import java.math.BigInteger

internal class RelayPin(
    val hostId: String,
    val profileId: String,
    @Transient val hostKey: String,
    val controllerId: String,
    @Transient val controllerKey: String,
    val environment: String,
    val roomId: String,
) {
    init {
        identifier(hostId)
        identifier(profileId)
        identifier(controllerId)
        decoded(controllerKey, 32)
        val y = BigInteger(1, decoded(hostKey, 32).reversedArray()).clearBit(255)
        require(y > BigInteger.ONE && y < BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(20)))
        RelayContext(environment, decoded(roomId, 16), 0)
    }

    fun verify(
        signature: String,
        message: ByteArray,
    ) {
        Ed25519Verify(decoded(hostKey, 32)).verify(decoded(signature, 64), message)
    }
}

internal class RelayCertificate(
    val pin: RelayPin,
    val generation: Long,
    @Transient private val key: ByteArray,
    @Transient val signature: String,
    private val start: Long,
    private val end: Long,
) {
    fun valid(now: Long): Boolean = now in start until end

    fun begin(
        now: Long,
        mono: () -> Long = ::monotonicMillis,
    ): RelayContext.Handshake =
        checkedRelay {
            check(valid(now))
            RelayContext(pin.environment, decoded(pin.roomId, 16), generation).begin(key, mono)
        }
}

internal class RelayKeyRotation(
    private val pin: RelayPin,
    previous: JsonObject? = null,
) {
    private var current: RelayCertificate? = null

    init {
        // An expired certificate still pins the lowest acceptable generation.
        if (previous != null) checkedRelay { verify(previous, previous.number("notBefore")) }
    }

    @Synchronized
    fun verify(
        input: JsonObject,
        now: Long,
    ): RelayCertificate =
        checkedRelay {
            input.fields("environment", "roomId", "generation", "relayKey", "notBefore", "notAfter", "signature")
            check(input.text("environment") == pin.environment && input.text("roomId") == pin.roomId)
            val generation = input.number("generation")
            check(generation <= 0xffffffffL)
            val signature = input.text("signature")
            val start = input.number("notBefore")
            val end = input.number("notAfter")
            check(now in start until end && end - start <= 120 * 86400000L)
            current?.let {
                check(generation > it.generation || (generation == it.generation && it.signature == signature))
            }
            val key = decoded(input.text("relayKey"), 32)
            pin.verify(signature, signed("relay-key-certificate", JsonObject(input - "signature")))
            RelayCertificate(pin, generation, key, signature, start, end).also { current = it }
        }
}
