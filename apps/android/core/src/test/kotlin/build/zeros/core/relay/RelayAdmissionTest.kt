package build.zeros.core.relay

import build.zeros.core.auth.DeviceSigner
import com.google.crypto.tink.subtle.Ed25519Sign
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

internal const val NOW = 1_800_000_000_000L

internal fun testSigner(label: String): DeviceSigner {
    val seed = sha256(label.encodeToByteArray())
    return DeviceSigner {
        if (it == null) {
            Ed25519Sign.KeyPair.newKeyPairFromSeed(seed).publicKey
        } else {
            Ed25519Sign(seed).sign(it)
        }
    }
}

internal fun uid(n: Int): String = "00000000-0000-4000-8000-" + n.toString().padStart(12, '0')

internal suspend fun testPin(
    host: DeviceSigner,
    device: DeviceSigner,
): RelayPin {
    val public = encoded(host.publicKey())
    return RelayPin(
        object : TrustedHostIdentity {
            override val hostId = uid(1)
            override val profileId = uid(2)
            override val signingKey = public
        },
        uid(5),
        encoded(device.publicKey()),
        "dev",
        encoded(ByteArray(16) { it.toByte() }),
    )
}

class RelayAdmissionTest {
    private val host = testSigner("host-vector")
    private val device = testSigner("controller-vector")

    private suspend fun certificate(
        pin: RelayPin,
        generation: Long,
        start: Long = NOW,
    ): JsonObject {
        val body =
            buildJsonObject {
                put("environment", pin.environment)
                put("roomId", pin.roomId)
                put("relayKey", encoded(sha256("relay-vector".encodeToByteArray())))
                put("generation", generation)
                put("notBefore", start)
                put("notAfter", start + 120 * 86400000L)
            }
        return JsonObject(
            body + ("signature" to JsonPrimitive(encoded(host.sign(signed("relay-key-certificate", body))))),
        )
    }

    @Test
    fun fixedExamplesAndRotation() =
        runTest {
            val pin = testPin(host, device)
            val rotation = RelayKeyRotation(pin)
            val first = certificate(pin, 7)
            val examples = fixture("v4.txt").trim().lines()
            assertTrue(sha256(canonical(first)).toHexString() == examples.first())
            val verified = rotation.verify(first, NOW)
            val proof = device.sign(deviceAccess(channel()))
            assertTrue(sha256(proof).toHexString() == examples.last())
            assertTrue(verified.generation == 7L)
            assertTrue(runCatching { rotation.verify(first, NOW - 1) }.isFailure)
            assertTrue(runCatching { rotation.verify(first, NOW + 120 * 86400000L) }.isFailure)
            val replacement = certificate(pin, 7, NOW + 1)
            assertTrue(runCatching { rotation.verify(replacement, NOW + 1) }.isFailure)
            val later = NOW + 121 * 86400000L
            val resumed = RelayKeyRotation(pin, first)
            assertTrue(runCatching { resumed.verify(certificate(pin, 6, later), later) }.isFailure)
            assertTrue(resumed.verify(certificate(pin, 8, later), later).generation == 8L)
            val newer = certificate(pin, 8)
            rotation.verify(newer, NOW)
            assertTrue(runCatching { rotation.verify(first, NOW) }.isFailure)
            assertTrue(runCatching { RelayKeyRotation(testPin(device, host)).verify(first, NOW) }.isFailure)
        }

    @Test
    fun consumesLateAndWrongChallengesBeforeSigning() =
        runTest {
            val pin = testPin(host, device)
            val cert = RelayKeyRotation(pin).verify(certificate(pin, 7), NOW)
            val pass =
                RelayPass.read(
                    pin,
                    buildJsonObject {
                        put("roomId", pin.roomId)
                        put("passId", encoded(ByteArray(16)))
                        put("scope", "session")
                        put("epoch", 1)
                        put("exp", NOW + 60000)
                        put("signature", encoded(ByteArray(64)))
                    },
                    NOW,
                )
            for (mode in 0..5) {
                var elapsed = 0L
                val session = channel()
                val admission = RelayAdmission(session, cert, pass, device, { NOW }, { elapsed })
                admission.introduce()
                val challenge =
                    buildJsonObject {
                        put("type", "challenge")
                        put("protocol", "zeros.remote")
                        put("version", 4)
                        put("hostVersions", kotlinx.serialization.json.JsonArray(listOf(JsonPrimitive(4))))
                        put("hostId", if (mode == 1) uid(2) else pin.hostId)
                        put("profileId", pin.profileId)
                        put("bootId", uid(3))
                        put("hostKey", if (mode == 5) pin.controllerKey else pin.hostKey)
                        put("nonce", encoded(ByteArray(32)))
                        put("expiresAt", if (mode == 2) NOW else NOW + 30000)
                        if (mode == 3) put("extra", true)
                    }
                if (mode == 0) elapsed = 15000
                if (mode == 4) session.close()
                assertTrue(runCatching { admission.answer(challenge) }.isFailure)
                assertFalse(session.active)
                assertTrue(runCatching { admission.answer(challenge) }.isFailure)
            }
        }
}
