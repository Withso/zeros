package build.zeros.core.relay

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RelayValidationTest {
    @Test
    fun hostPinRequiresTrustedIdentity() {
        assertTrue(
            RelayPin::class.java.declaredConstructors.none { constructor ->
                constructor.parameterTypes.all { it == String::class.java }
            },
        )
    }

    @Test
    fun passScopeRoomAndExpiry() =
        runTest {
            val pin = testPin(testSigner("host-vector"), testSigner("controller-vector"))
            val body =
                buildJsonObject {
                    put("roomId", pin.roomId)
                    put("passId", encoded(ByteArray(16)))
                    put("scope", "session")
                    put("epoch", 1)
                    put("exp", NOW + 1)
                    put("signature", encoded(ByteArray(64)))
                }
            assertTrue(runCatching { RelayPass.read(pin, body, NOW + 1) }.isFailure)
            val changes =
                mapOf(
                    "scope" to JsonPrimitive("pairing"),
                    "epoch" to JsonPrimitive(0),
                    "exp" to JsonPrimitive(1L shl 53),
                    "roomId" to JsonPrimitive(encoded(ByteArray(16))),
                    "signature" to JsonPrimitive(encoded(ByteArray(63))),
                    "passId" to JsonPrimitive(encoded(ByteArray(16)) + "="),
                    "extra" to JsonPrimitive("private diagnostic"),
                )
            for ((key, value) in changes) {
                val failure =
                    runCatching {
                        RelayPass.read(
                            pin,
                            JsonObject(body + (key to value)),
                            NOW,
                        )
                    }.exceptionOrNull()
                assertTrue(failure is RelayFailure && failure.cause == null && failure.message == null)
            }
        }

    @Test
    fun rejectsExcessCreditAndReorderedBulk() {
        val id = RelayRecord(1uL, 1)
        val receiver = channel()
        val stream = RelayStream(id, receiver, ReassemblyBudget())
        val credit = id.seal(channel(), Part(Kind.Credit, Lane.Control, grant = 1))
        assertTrue(runCatching { stream.receive(credit) }.isFailure)
        assertFalse(receiver.active)
        val other = RelayStream(id, channel(), ReassemblyBudget()).apply { admit() }
        val data = id.seal(channel(), Part(Kind.Data, Lane.Bulk, index = 1, total = 65482, bytes = ByteArray(1)))
        other.receive(data)
        assertTrue(runCatching { other.takeBulk() }.isFailure)
        assertFalse(other.endOfInput())
    }

    @Test
    fun emptyAndMalformedInputsAreOpaque() {
        for (input in listOf("", "[]", "{", "false", "private diagnostic")) {
            val failure = runCatching { parseObject(input.encodeToByteArray()) }.exceptionOrNull()
            assertTrue(failure is RelayFailure && failure.cause == null && failure.message == null)
        }
    }
}
