package build.zeros.cloud

import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.CREATE
import java.nio.file.StandardOpenOption.READ
import java.nio.file.StandardOpenOption.TRUNCATE_EXISTING
import java.nio.file.StandardOpenOption.WRITE
import java.security.GeneralSecurityException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Where the key of a [SealedFile] lives. */
internal interface SealingKey {
    /** Null when there is none, so nothing sealed before can be opened again. */
    fun find(): SecretKey?

    /** Takes the place of an earlier one. */
    fun create(): SecretKey

    /** Whether [failure] says the key is gone for good. Every other failure may pass. */
    fun isLost(failure: Exception): Boolean
}

/** One small file that is encrypted, and replaced whole or not at all. */
internal class SealedFile(
    file: File,
    private val key: SealingKey,
) {
    private val path = file.toPath()
    private val next = file.resolveSibling("${file.name}.next").toPath()

    /** Null when there is no file, or one that nothing can open any more. */
    @Throws(IOException::class, GeneralSecurityException::class)
    fun read(): ByteArray? {
        val sealed =
            try {
                Files.readAllBytes(path)
            } catch (_: NoSuchFileException) {
                return null
            }
        if (sealed.size < NONCE_BYTES) return null
        return try {
            val cipher = Cipher.getInstance(CIPHER)
            cipher.init(
                Cipher.DECRYPT_MODE,
                key.find() ?: return null,
                GCMParameterSpec(TAG_BITS, sealed, 0, NONCE_BYTES),
            )
            cipher.doFinal(sealed, NONCE_BYTES, sealed.size - NONCE_BYTES)
        } catch (_: AEADBadTagException) {
            null
        } catch (failure: Exception) {
            if (key.isLost(failure)) null else throw failure
        }
    }

    /** Returns once the new content would survive the phone losing power. */
    @Throws(IOException::class, GeneralSecurityException::class)
    fun write(content: ByteArray) {
        val sealed =
            try {
                seal(content, key.find() ?: key.create())
            } catch (failure: Exception) {
                if (key.isLost(failure)) seal(content, key.create()) else throw failure
            }
        FileChannel.open(next, CREATE, WRITE, TRUNCATE_EXISTING).use { channel ->
            while (sealed.any { it.hasRemaining() }) channel.write(sealed)
            channel.force(true)
        }
        Files.move(next, path, ATOMIC_MOVE, REPLACE_EXISTING)
        saveFolder()
    }

    @Throws(IOException::class)
    fun delete() {
        Files.deleteIfExists(next)
        if (Files.deleteIfExists(path)) saveFolder()
    }

    private fun seal(
        content: ByteArray,
        key: SecretKey,
    ): Array<ByteBuffer> {
        val cipher = Cipher.getInstance(CIPHER)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val nonce = cipher.iv
        check(nonce.size == NONCE_BYTES)
        return arrayOf(ByteBuffer.wrap(nonce), ByteBuffer.wrap(cipher.doFinal(content)))
    }

    /** Without this, losing power can bring the earlier file back. */
    private fun saveFolder() {
        FileChannel.open(path.parent, READ).use { it.force(true) }
    }

    private companion object {
        const val CIPHER = "AES/GCM/NoPadding"
        const val NONCE_BYTES = 12
        const val TAG_BITS = 128
    }
}
