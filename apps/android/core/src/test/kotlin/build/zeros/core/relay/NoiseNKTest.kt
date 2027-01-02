package build.zeros.core.relay

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

internal fun fixture(name: String): String =
    checkNotNull(NoiseNKTest::class.java.getResourceAsStream("/relay/$name")).bufferedReader().use { it.readText() }

private fun JsonObject.bytes(name: String) = getValue(name).jsonPrimitive.content.hexToByteArray()

class NoiseNKTest {
    @Test
    fun publishedHandshakesAndTransport() {
        for (source in listOf("snow", "cacophony")) {
            val vectors = Json.parseToJsonElement(fixture("$source.json")).jsonArray
            assertTrue(vectors.isNotEmpty())
            for (element in vectors) {
                val vector = element.jsonObject
                val messages = vector.getValue("messages").jsonArray.map { it.jsonObject }
                val nk =
                    NoiseNK(
                        vector.bytes("init_remote_static"),
                        vector.bytes("init_prologue"),
                        vector.bytes("init_ephemeral"),
                    )
                val first = nk.write(messages[0].bytes("payload"))
                assertTrue(first.contentEquals(messages[0].bytes("ciphertext")))
                val second = nk.read(messages[1].bytes("ciphertext"))
                assertTrue(second.contentEquals(messages[1].bytes("payload")))
                val session = nk.split()
                assertTrue(runCatching { nk.split() }.isFailure)
                if ("handshake_hash" in
                    vector
                ) {
                    assertTrue(session.binding.contentEquals(vector.bytes("handshake_hash")))
                }
                for ((index, record) in messages.drop(2).withIndex()) {
                    val plain = record.bytes("payload")
                    val packet = record.bytes("ciphertext")
                    if (index % 2 == 0) {
                        assertTrue(session.seal(plain).contentEquals(packet))
                    } else {
                        assertTrue(session.open(packet).contentEquals(plain))
                    }
                }
            }
        }
    }

    @Test
    fun consumedEvenOnFailure() {
        val room = ByteArray(16)
        val context = RelayContext("alpha", room, 0xffffffffL)
        val base = ByteArray(32).apply { this[0] = 9 }
        for (size in listOf(0, 47, 48, 49, 65536)) {
            val attempt = context.begin(base)
            assertTrue(attempt.message.size == 48)
            assertTrue(runCatching { attempt.finish(ByteArray(size)) }.isFailure)
            assertTrue(runCatching { attempt.finish(ByteArray(48)) }.isFailure)
        }
        assertTrue(runCatching { context.begin(ByteArray(32)) }.isFailure)
        assertTrue(runCatching { RelayContext("", room, 0) }.isFailure)
        assertTrue(runCatching { RelayContext("dev", room, 1L shl 32) }.isFailure)
        assertTrue(runCatching { RelayContext("dev", ByteArray(15), 0) }.isFailure)
        val repeated = NoiseNK(base, room)
        repeated.write(ByteArray(0))
        assertTrue(runCatching { repeated.write(ByteArray(0)) }.isFailure)
        assertTrue(
            repeated.javaClass.getDeclaredField("secret").run {
                isAccessible = true
                (get(repeated) as ByteArray).all { it == 0.toByte() }
            },
        )
        val state = NoiseNK(base, room)
        assertTrue(runCatching { state.write(ByteArray(65488)) }.isFailure)
        assertTrue(runCatching { state.write(ByteArray(0)) }.isFailure)
    }

    @Test
    fun bothClocksAndDirections() {
        var wall = 0L
        var mono = 0L

        fun fresh() = RelaySession(ByteArray(32), ByteArray(32), ByteArray(32), { wall }, { mono })
        for (clock in 0..1) {
            val session = fresh()
            assertTrue(session.seal(ByteArray(65519)).size == 65535)
            if (clock == 0) wall += 86400000 else mono += 86400000
            assertFalse(session.active)
            assertTrue(runCatching { session.seal(ByteArray(1)) }.isFailure)
        }
        for (field in listOf("sent", "received")) {
            val session = fresh()
            session.javaClass.getDeclaredField(field).apply {
                isAccessible = true
                setLong(session, 1L shl 31)
            }
            assertFalse(session.active)
            assertTrue(runCatching { session.seal(ByteArray(0)) }.isFailure)
        }
        for (size in listOf(15, 16, 65536)) {
            val session = fresh()
            assertTrue(runCatching { session.open(ByteArray(size)) }.isFailure)
            assertFalse(session.active)
        }
        val session = fresh()
        assertTrue(runCatching { session.seal(ByteArray(65520)) }.isFailure)
        assertFalse(session.active)
    }
}
