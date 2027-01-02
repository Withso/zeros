package build.zeros.core.relay

import com.google.crypto.tink.subtle.Ed25519Verify
import kotlinx.serialization.json.JsonObject

// Supplied only by an existing pairing that validated the signing identity before pinning it.
internal interface TrustedHostIdentity {
    val hostId: String
    val profileId: String
    val signingKey: String
}

internal class RelayPin(
    host: TrustedHostIdentity,
    val controllerId: String,
    @Transient val controllerKey: String,
    val environment: String,
    val roomId: String,
) {
    val hostId = identifier(host.hostId)
    val profileId = identifier(host.profileId)

    @Transient val hostKey = host.signingKey

    @Transient private val verifier = Ed25519Verify(decoded(hostKey, 32))

    init {
        identifier(controllerId)
        decoded(controllerKey, 32)
        RelayContext(environment, decoded(roomId, 16), 0)
    }

    fun verify(
        signature: String,
        message: ByteArray,
    ) {
        verifier.verify(decoded(signature, 64), message)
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
