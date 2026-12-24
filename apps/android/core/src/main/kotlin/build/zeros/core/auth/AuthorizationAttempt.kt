package build.zeros.core.auth

import build.zeros.core.auth.AuthFailure.Reason
import kotlinx.serialization.Serializable
import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.Base64

/** One sign-in on its way through the browser. It is used once, and only within ten minutes. */
@Serializable
internal class AuthorizationAttempt private constructor(
    val verifier: Secret,
    private val state: Secret,
    private val deadline: Long,
) {
    fun start(
        config: AuthConfig,
        fresh: Boolean,
    ): String {
        val challenge = MessageDigest.getInstance("SHA-256").digest(verifier.value.encodeToByteArray()).urlSafe()
        return "${config.start}?state=${state.value}&code_challenge=$challenge" + if (fresh) "&fresh=1" else ""
    }

    fun isOver(now: Instant): Boolean = now.epochSecond >= deadline

    /** What the address the browser came back with says, or null when it doesn't answer this attempt. */
    fun answer(
        callback: String,
        config: AuthConfig,
    ): Map<String, List<String>>? {
        val fields = callbackFields(callback, config)
        val received = fields?.get("state")?.singleOrNull() ?: return null
        return fields.takeIf { MessageDigest.isEqual(received.encodeToByteArray(), state.value.encodeToByteArray()) }
    }

    /** The one-time code in an [answer] to this attempt. */
    fun code(
        fields: Map<String, List<String>>,
        now: Instant,
    ): Secret {
        if (isOver(now)) throw AuthFailure(Reason.TimedOut)
        val codes = fields["code"].orEmpty()
        val errors = fields["error"].orEmpty()
        if (codes.isEmpty() && errors.size == 1 && errors.single().isNotEmpty()) {
            throw AuthFailure(Reason.ProviderDenied)
        }
        val code = codes.singleOrNull()
        if (code.isNullOrEmpty() || code.length > MAX_CODE_LENGTH || errors.isNotEmpty()) {
            throw AuthFailure(Reason.Callback)
        }
        return Secret(code)
    }

    companion object {
        private const val LIFETIME_SECONDS = 600L
        private const val MAX_CALLBACK_LENGTH = 16_384
        private const val MAX_CODE_LENGTH = 8_192

        fun begin(
            config: AuthConfig,
            now: Instant,
        ): AuthorizationAttempt =
            AuthorizationAttempt(
                verifier = Secret(randomToken()),
                state = Secret(config.statePrefix + randomToken()),
                deadline = now.epochSecond + LIFETIME_SECONDS,
            )

        private fun randomToken(): String = ByteArray(32).also(SecureRandom()::nextBytes).urlSafe()

        private fun ByteArray.urlSafe(): String = Base64.getUrlEncoder().withoutPadding().encodeToString(this)

        private fun callbackFields(
            callback: String,
            config: AuthConfig,
        ): Map<String, List<String>>? {
            if (callback.length > MAX_CALLBACK_LENGTH) return null
            val uri =
                try {
                    URI(callback)
                } catch (_: URISyntaxException) {
                    return null
                }
            val expected =
                uri.scheme == "https" && uri.rawAuthority == config.callbackHost &&
                    uri.rawPath == config.callbackPath && uri.rawFragment == null
            if (!expected) return null
            return try {
                uri.rawQuery.orEmpty().split("&").groupBy(
                    keySelector = { it.substringBefore("=").decoded() },
                    valueTransform = { it.substringAfter("=", "").decoded() },
                )
            } catch (_: IllegalArgumentException) {
                null
            }
        }

        private fun String.decoded(): String = URLDecoder.decode(this, "UTF-8")
    }
}
