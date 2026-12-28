package build.zeros.core.send

import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.UUID

private val namespace = UUID.fromString("6f3c1c5e-8a0b-4d53-9b1e-2f7c4a90d6e1")

/** Both phones use this UUIDv5 name so the server admits only one automatic continuation of a turn. */
internal fun continuationId(
    chatId: String,
    turnId: String,
): String {
    val digest = MessageDigest.getInstance("SHA-1")
    digest.update(
        ByteBuffer
            .allocate(16)
            .putLong(namespace.mostSignificantBits)
            .putLong(namespace.leastSignificantBits)
            .array(),
    )
    val hash = digest.digest("continue\n$chatId\n$turnId".toByteArray(Charsets.UTF_8))
    hash[6] = ((hash[6].toInt() and 0x0f) or 0x50).toByte()
    hash[8] = ((hash[8].toInt() and 0x3f) or 0x80).toByte()
    val bytes = ByteBuffer.wrap(hash)
    return UUID(bytes.long, bytes.long).toString()
}
