package build.zeros.core.relay

import build.zeros.core.auth.DeviceSigner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.security.SecureRandom

internal fun deviceAccess(session: RelaySession): ByteArray = domain("device-access") + session.binding

internal class RelayAdmission(
    private val session: RelaySession,
    private val certificate: RelayCertificate,
    private val pass: RelayPass,
    private val signer: DeviceSigner,
    private val wall: () -> Long = System::currentTimeMillis,
    private val mono: () -> Long = ::monotonicMillis,
) {
    private enum class Phase { Start, Challenge, Result, Live, Done }

    private val pin = certificate.pin
    private val lock = Mutex()
    private val versions = JsonArray(listOf(JsonPrimitive(4)))
    private var phase = Phase.Start
    private var since = mono()
    private var start = wall()

    @Transient private lateinit var nonce: String

    @Transient private lateinit var transcript: ByteArray

    private fun live(limit: Long) {
        val now = wall()
        check(session.active && certificate.valid(now) && pass.pin === pin && now < pass.exp)
        check(mono() - since in 0 until limit && now - start in 0 until limit)
    }

    private suspend fun <T> step(
        expected: Phase,
        next: Phase,
        block: suspend (Boolean) -> T,
    ): T =
        lock.withLock {
            try {
                val established = phase == Phase.Live && expected == Phase.Result
                check(phase == expected || established)
                phase = Phase.Done
                val limit = if (expected == Phase.Start) 5000L else 15000L
                if (!established) live(limit)
                check(encoded(signer.publicKey()) == pin.controllerKey)
                val value = block(established)
                check(session.active)
                if (!established) live(limit)
                since = mono()
                start = wall()
                phase = next
                value
            } catch (failure: Exception) {
                session.close()
                if (failure is CancellationException) throw failure
                throw RelayFailure()
            }
        }

    suspend fun introduce(): ByteArray =
        step(Phase.Start, Phase.Challenge) {
            nonce = encoded(ByteArray(32).also(SecureRandom()::nextBytes))
            val proof = encoded(signer.sign(deviceAccess(session)))
            buildJsonObject {
                put("type", "introduce")
                put("protocol", "zeros.remote")
                put("versions", versions)
                put("nonce", nonce)
                put("controllerKey", pin.controllerKey)
                put("mode", "admit")
                put("proof", proof)
            }.toString().encodeToByteArray()
        }

    suspend fun answer(input: JsonObject): ByteArray =
        step(Phase.Challenge, Phase.Result) {
            input.fields(
                "type",
                "protocol",
                "version",
                "hostVersions",
                "hostId",
                "profileId",
                "bootId",
                "hostKey",
                "nonce",
                "expiresAt",
            )
            check(input.text("type") == "challenge" && input.text("protocol") == "zeros.remote")
            check(input.number("version") == 4L && input["hostVersions"] == versions)
            check(
                input.text("hostKey") == pin.hostKey && input.text("hostId") == pin.hostId &&
                    input.text("profileId") == pin.profileId,
            )
            val boot = identifier(input.text("bootId"))
            val challenge = input.text("nonce")
            decoded(challenge, 32)
            val expiry = input.number("expiresAt")
            check(wall() < expiry)
            val fields =
                buildJsonArray {
                    add("zeros.remote.transcript.v4")
                    add("admit")
                    add(4)
                    add(versions)
                    add(versions)
                    add(pin.hostId)
                    add(pin.profileId)
                    add(boot)
                    add(pin.hostKey)
                    add(challenge)
                    add(expiry)
                    add(nonce)
                    add(pin.controllerId)
                    add(pin.controllerKey)
                    add("relay")
                    add(encoded(session.binding))
                    add(pin.roomId)
                    add(pin.environment)
                    add(certificate.generation)
                }
            transcript = sha256(fields.toString().encodeToByteArray())
            val signature = encoded(signer.sign(signed("controller-hello", transcript = transcript)))
            check(wall() < expiry)
            buildJsonObject {
                put("type", "hello")
                put("controllerKey", pin.controllerKey)
                put("controllerId", pin.controllerId)
                put("signature", signature)
            }.toString().encodeToByteArray()
        }

    suspend fun verify(input: JsonObject): RelayResult {
        val result =
            step(Phase.Result, Phase.Live) { established ->
                input.fields("body", "signature")
                val body = input.getValue("body").jsonObject
                val type = body.text("type")
                check(type == "access-ended" || (!established && type == "welcome"))
                val parsed = RelayResult.read(pin, body, wall())
                pin.verify(input.text("signature"), signed("host-$type", body, transcript))
                parsed
            }
        if (result is RelayResult.Ended || pass.scope != "session") session.close()
        return result
    }
}
