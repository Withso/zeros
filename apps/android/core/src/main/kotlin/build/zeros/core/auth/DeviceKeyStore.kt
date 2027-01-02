package build.zeros.core.auth

import com.google.crypto.tink.subtle.Ed25519Sign
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

public abstract class DeviceKeyStore {
    protected abstract fun save(seed: ByteArray)

    protected abstract fun load(): ByteArray?

    protected abstract fun erase()

    // A failed vault reset can leave an ended sign-in on disk even after its account has gone.
    @Transient protected open var retired: ByteArray? = null

    private fun SavedSession.identifier(): ByteArray =
        MessageDigest.getInstance("SHA-256").digest(sessionId.encodeToByteArray())

    internal fun retire(session: SavedSession) {
        retired = session.identifier()
    }

    internal fun checkActive(session: SavedSession) {
        val previous = retired ?: return
        if (previous.size != 32 ||
            previous.contentEquals(session.identifier())
        ) {
            throw AuthFailure(AuthFailure.Reason.Storage)
        }
    }

    internal fun cleanUp() {
        try {
            remove()
        } catch (failure: AuthFailure) {
            val remaining =
                try {
                    load()
                } catch (_: Exception) {
                    throw failure
                }
            if (remaining != null) {
                remaining.fill(0)
                throw failure
            }
        }
        clearRetirement()
    }

    internal fun clearRetirement() {
        retired = null
    }

    internal fun remove() {
        try {
            erase()
        } catch (_: Exception) {
            throw AuthFailure(AuthFailure.Reason.Storage)
        }
    }

    internal fun create(): Secret? =
        try {
            erase()
            val seed = ByteArray(32)
            try {
                SecureRandom().nextBytes(seed)
                save(seed)
                val pin = fingerprint(seed)
                use(pin, null)
                pin
            } finally {
                seed.fill(0)
            }
        } catch (_: Exception) {
            try {
                remove()
            } catch (_: AuthFailure) {
                // An unmarked key is never loaded. The next creation erases it first.
            }
            null
        }

    internal fun use(
        pin: Secret,
        message: ByteArray?,
    ): ByteArray =
        try {
            val seed = checkNotNull(load())
            try {
                check(seed.size == 32 && fingerprint(seed) == pin)
                if (message == null) {
                    Ed25519Sign.KeyPair.newKeyPairFromSeed(seed).publicKey
                } else {
                    Ed25519Sign(seed).sign(message)
                }
            } finally {
                seed.fill(0)
            }
        } catch (_: Exception) {
            throw AuthFailure(AuthFailure.Reason.Storage)
        }

    private fun fingerprint(seed: ByteArray): Secret =
        Secret(
            Base64.getUrlEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(seed)),
        )
}

internal class DeviceSigner(
    @Transient private val operation: suspend (ByteArray?) -> ByteArray,
) {
    suspend fun publicKey(): ByteArray = operation(null)

    suspend fun sign(message: ByteArray): ByteArray = operation(message.copyOf())

    override fun toString(): String = "DeviceSigner"
}
