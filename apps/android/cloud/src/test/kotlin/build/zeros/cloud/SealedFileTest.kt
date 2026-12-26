package build.zeros.cloud

import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.io.IOException
import java.security.InvalidKeyException
import java.security.ProviderException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull

class SealedFileTest {
    @TempDir
    lateinit var folder: File

    private val key = SoftwareKey()
    private val file get() = folder.resolve("auth")
    private val sealed get() = SealedFile(file, key)

    @Test
    fun `reads what was written last`() {
        assertNull(sealed.read())
        sealed.write(FIRST)
        sealed.write(SECOND)
        assertContentEquals(SECOND, sealed.read())
        assertEquals(listOf("auth"), folder.list()?.toList())
    }

    @Test
    fun `never writes the content in the open or twice the same way`() {
        sealed.write(FIRST)
        val once = file.readBytes()
        sealed.write(FIRST)
        assertFalse(once.decodeToString().contains(FIRST.decodeToString()))
        assertFalse(once.contentEquals(file.readBytes()))
    }

    @Test
    fun `a file changed or cut short is none`() {
        sealed.write(FIRST)
        val whole = file.readBytes()
        file.writeBytes(whole.apply { this[size - 1] = (this[size - 1] + 1).toByte() })
        assertNull(sealed.read())
        file.writeBytes(whole.copyOf(5))
        assertNull(sealed.read())
        file.writeBytes(ByteArray(0))
        assertNull(sealed.read())
    }

    @Test
    fun `without its key the file is none and can be written again`() {
        sealed.write(FIRST)
        key.current = null
        assertNull(sealed.read())
        sealed.write(SECOND)
        assertContentEquals(SECOND, sealed.read())
    }

    @Test
    fun `a key lost for good counts as none`() {
        sealed.write(FIRST)
        key.failure = InvalidKeyException(LOST)
        assertNull(sealed.read())
        sealed.write(SECOND)
        assertContentEquals(SECOND, sealed.read())
    }

    @Test
    fun `a key that can't be reached now leaves the file alone`() {
        sealed.write(FIRST)
        key.failure = ProviderException("busy")
        assertFailsWith<ProviderException> { sealed.read() }
        assertFailsWith<ProviderException> { sealed.write(SECOND) }
        key.failure = null
        assertContentEquals(FIRST, sealed.read())
    }

    @Test
    fun `a write that fails keeps the earlier content`() {
        sealed.write(FIRST)
        val blocked = folder.resolve("auth.next").apply { mkdir() }
        assertFailsWith<IOException> { sealed.write(SECOND) }
        assertContentEquals(FIRST, sealed.read())
        blocked.delete()
    }

    @Test
    fun `a write cut short by the system leaves nothing behind once it is repeated or deleted`() {
        sealed.write(FIRST)
        folder.resolve("auth.next").writeText("half")
        assertContentEquals(FIRST, sealed.read())
        sealed.delete()
        assertEquals(emptyList(), folder.list()?.toList())
        assertNull(sealed.read())
        sealed.delete()
    }

    private class SoftwareKey : SealingKey {
        var current: SecretKey? = null
        var failure: Exception? = null

        override fun find(): SecretKey? {
            failure?.let { throw it }
            return current
        }

        override fun create(): SecretKey {
            failure = null
            return KeyGenerator
                .getInstance("AES")
                .apply { init(256) }
                .generateKey()
                .also { current = it }
        }

        override fun isLost(failure: Exception): Boolean = failure.message == LOST
    }

    private companion object {
        const val LOST = "lost"
        val FIRST = "first credential".encodeToByteArray()
        val SECOND = "second".encodeToByteArray()
    }
}
