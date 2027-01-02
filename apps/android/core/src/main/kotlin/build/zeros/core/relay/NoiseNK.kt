package build.zeros.core.relay

import com.google.crypto.tink.subtle.Hkdf
import com.google.crypto.tink.subtle.X25519
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

internal class RelayFailure : Exception()

internal inline fun <T> checkedRelay(block: () -> T): T =
    try {
        block()
    } catch (_: Exception) {
        throw RelayFailure()
    }

internal fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

internal fun transform(
    encrypt: Boolean,
    key: ByteArray,
    counter: Long,
    input: ByteArray,
    associated: ByteArray,
): ByteArray {
    val nonce =
        ByteBuffer
            .allocate(12)
            .order(ByteOrder.LITTLE_ENDIAN)
            .putLong(4, counter)
            .array()
    val android = System.getProperty("java.vm.name") == "Dalvik"
    val name = if (android) "ChaCha20/Poly1305/NoPadding" else "ChaCha20-Poly1305"
    val cipher = Cipher.getInstance(name)
    cipher.init(
        if (encrypt) Cipher.ENCRYPT_MODE else Cipher.DECRYPT_MODE,
        SecretKeySpec(key, "ChaCha20"),
        IvParameterSpec(nonce),
    )
    if (associated.isNotEmpty()) cipher.updateAAD(associated)
    return cipher.doFinal(input)
}

internal class NoiseNK(
    responder: ByteArray,
    prologue: ByteArray,
    ephemeral: ByteArray = X25519.generatePrivateKey(),
) {
    private enum class Phase { First, Second, Split, Done }

    private var phase = Phase.First

    @Transient private val secret = ephemeral

    @Transient private val peer = responder.copyOf()

    @Transient private var chain = "Noise_NK_25519_ChaChaPoly_SHA256".encodeToByteArray()

    @Transient private var hash = sha256(sha256(chain + prologue) + peer)

    init {
        require(peer.size == 32 && secret.size == 32)
    }

    private fun derive(input: ByteArray): ByteArray =
        try {
            Hkdf.computeHkdf("HmacSHA256", input, chain, ByteArray(0), 64)
        } finally {
            chain.fill(0)
            input.fill(0)
        }

    private fun mix(
        remote: ByteArray,
        public: ByteArray,
        input: ByteArray,
        encrypt: Boolean,
    ): ByteArray {
        hash = sha256(hash + public)
        val shared = X25519.computeSharedSecret(secret, remote)
        check(shared.size == 32 && !MessageDigest.isEqual(shared, ByteArray(32)))
        val output = derive(shared)
        chain = output.copyOfRange(0, 32)
        val key = output.copyOfRange(32, 64)
        output.fill(0)
        return try {
            val result = transform(encrypt, key, 0, input, hash)
            hash = sha256(hash + if (encrypt) result else input)
            result
        } finally {
            key.fill(0)
        }
    }

    private inline fun <T> step(
        expected: Phase,
        next: Phase,
        block: () -> T,
    ): T =
        checkedRelay {
            val previous = phase
            phase = Phase.Done
            try {
                check(previous == expected)
                block().also { phase = next }
            } finally {
                if (phase != Phase.Second) secret.fill(0)
                if (phase == Phase.Done) close()
            }
        }

    @Synchronized
    fun write(payload: ByteArray): ByteArray =
        step(Phase.First, Phase.Second) {
            check(payload.size <= 65535 - 48)
            val public = X25519.publicFromPrivate(secret)
            public + mix(peer, public, payload, true)
        }

    @Synchronized
    fun read(message: ByteArray): ByteArray =
        step(Phase.Second, Phase.Split) {
            check(message.size in 48..65535)
            val public = message.copyOf(32)
            mix(public, public, message.copyOfRange(32, message.size), false)
        }

    @Synchronized
    fun split(): RelaySession =
        step(Phase.Split, Phase.Done) {
            val keys = derive(ByteArray(0))
            try {
                RelaySession(hash, keys.copyOf(32), keys.copyOfRange(32, 64))
            } finally {
                keys.fill(0)
            }
        }

    @Synchronized
    fun close() {
        phase = Phase.Done
        chain.fill(0)
        secret.fill(0)
    }
}
