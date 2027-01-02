package build.zeros.cloud

import android.content.Context
import android.os.Build
import android.security.KeyStoreException
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import build.zeros.core.auth.AuthFailure
import build.zeros.core.auth.AuthRecord
import build.zeros.core.auth.AuthVault
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * Keeps the sign-in in a file that only a key of this phone opens. The key never leaves the Android Keystore, and the
 * file is outside every backup.
 */
public class KeystoreAuthVault(
    context: Context,
) : AuthVault {
    private val key = KeystoreKey("build.zeros.auth")
    private val file = SealedFile(context.noBackupFilesDir.resolve("auth"), key)

    /** A record that can never be opened again counts as none, so the person can sign in. */
    override fun read(): AuthRecord? =
        storing {
            try {
                file.read()?.let { json.decodeFromString(AuthRecord.serializer(), it.decodeToString()) }
            } catch (_: SerializationException) {
                null
            }
        }

    override fun write(record: AuthRecord?): Unit =
        storing {
            if (record == null) {
                file.delete()
            } else {
                file.write(json.encodeToString(AuthRecord.serializer(), record).encodeToByteArray())
            }
        }

    override fun reset(): Unit =
        storing {
            file.delete()
            key.delete()
        }

    private inline fun <T> storing(work: () -> T): T =
        try {
            work()
        } catch (_: IOException) {
            throw AuthFailure(AuthFailure.Reason.Storage)
        } catch (_: GeneralSecurityException) {
            throw AuthFailure(AuthFailure.Reason.Storage)
        } catch (_: RuntimeException) {
            // How the Keystore reports many of its own failures, such as a service that is just starting again.
            throw AuthFailure(AuthFailure.Reason.Storage)
        }

    private companion object {
        val json = Json { ignoreUnknownKeys = true }
    }
}

/** The key [alias] in the Android Keystore. */
internal class KeystoreKey(
    private val alias: String,
) : SealingKey {
    private val store by lazy { KeyStore.getInstance(PROVIDER).apply { load(null) } }

    override fun find(): SecretKey? = store.getKey(alias, null) as SecretKey?

    override fun create(): SecretKey {
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        val spec =
            KeyGenParameterSpec
                .Builder(alias, purposes)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(KEY_BITS)
                .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).run {
            init(spec)
            generateKey()
        }
    }

    fun delete() = store.deleteEntry(alias)

    /** Only Android 13 and newer say which failures are final. */
    override fun isLost(failure: Exception): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            generateSequence<Throwable>(failure) { it.cause }.filterIsInstance<KeyStoreException>().any {
                it.numericErrorCode == KeyStoreException.ERROR_KEY_CORRUPTED ||
                    it.numericErrorCode == KeyStoreException.ERROR_KEY_DOES_NOT_EXIST
            }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val KEY_BITS = 256
    }
}
