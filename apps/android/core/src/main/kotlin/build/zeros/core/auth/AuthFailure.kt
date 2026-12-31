package build.zeros.core.auth

import build.zeros.core.HttpResponse
import build.zeros.core.WireJson
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.time.DateTimeException
import java.time.Instant
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** Why a sign-in, a check of it or a request with it didn't go through. */
public class AuthFailure(
    public val reason: Reason,
    /** The oldest version the server still accepts, with [Reason.UpgradeRequired]. */
    public val minimumVersion: String? = null,
) : Exception(reason.name) {
    public enum class Reason {
        UpgradeRequired,

        /** The address the browser came back with isn't an answer to the sign-in that was started. */
        Callback,
        ProviderDenied,

        /** The server doesn't accept this app's sign-ins (yet). */
        ClientDisabled,
        TimedOut,

        /** No answer, or one that only says "not now". What was saved stays. */
        Unavailable,
        InvalidGrant,

        /** An answer about another person, session or app than the one signed in. */
        Binding,
        SignedOut,
        Busy,
        Storage,

        /** The account waits for its deletion. [AuthSession.restoreAccount] can still keep it. */
        DeletionScheduled,

        /** The server wants to see a new sign-in for this. */
        NeedsFreshSignIn,

        /** The provider or the server answered and turned the sign-in down, so this never counts as being offline. */
        Refused,
    }
}

/** An answer of the server other than success. */
public class HttpException internal constructor(
    public val status: Int,
    public val code: String?,
    public val retryAfter: Duration?,
    internal val clientDisabled: Boolean,
    internal val minimumVersion: String?,
    /** The agent that has no login, and whose login that would be. */
    internal val agent: String? = null,
    internal val loginRequiredFrom: String? = null,
    internal val repository: String? = null,
    internal val branch: String? = null,
) : Exception("$status ${code.orEmpty()}") {
    public val isTransient: Boolean get() = status == 408 || status == 429 || status in 500..599

    /** The answers that end every request alike, whatever it asked for. */
    internal fun failure(): AuthFailure? =
        when {
            status == 426 -> AuthFailure(AuthFailure.Reason.UpgradeRequired, minimumVersion)
            clientDisabled -> AuthFailure(AuthFailure.Reason.ClientDisabled)
            else -> null
        }
}

internal fun HttpResponse.exception(now: Instant): HttpException {
    val error = runCatching { WireJson.parseToJsonElement(body.decodeToString()) }.getOrNull().field("error")
    val code = error.field("code").text ?: error.text
    return HttpException(
        status = status,
        code = code,
        retryAfter = headers["retry-after"]?.let { retryAfter(it, now) },
        clientDisabled =
            status == 401 && code == "unauthorized" &&
                error.field("message").text?.contains("[AUTH_CLIENT_ID_REJECTED]") == true,
        minimumVersion = error.field("minimumVersion").text,
        agent = error.field("agent").text,
        loginRequiredFrom = error.field("loginRequiredFrom").text,
        repository = error.field("details").field("repository").text,
        branch = error.field("details").field("branch").text,
    )
}

private fun JsonElement?.field(name: String): JsonElement? = (this as? JsonObject)?.get(name)

private val JsonElement?.text: String?
    get() = (this as? JsonPrimitive)?.contentOrNull

private fun retryAfter(
    raw: String,
    now: Instant,
): Duration? {
    raw.toLongOrNull()?.let { return if (it >= 0) it.seconds else null }
    return try {
        val at = ZonedDateTime.parse(raw, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant()
        (at.epochSecond - now.epochSecond).coerceAtLeast(0).seconds
    } catch (_: DateTimeException) {
        null
    }
}
