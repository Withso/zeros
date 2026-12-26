package build.zeros.core.auth

import build.zeros.core.HttpRequest
import build.zeros.core.HttpResponse
import build.zeros.core.HttpTransport
import build.zeros.core.MeResponse
import build.zeros.core.WireJson
import build.zeros.core.auth.AuthFailure.Reason
import kotlinx.coroutines.delay
import java.io.IOException
import java.time.Clock
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds

/** The requests that sign in, renew, check and end a session. */
internal class AuthWire(
    val config: AuthConfig,
    private val transport: HttpTransport,
    private val clock: Clock,
) {
    suspend fun exchange(
        code: Secret,
        verifier: Secret,
    ): TokenReply =
        grant(
            attempts = 1,
            "grant_type" to "authorization_code",
            "code" to code.value,
            "code_verifier" to verifier.value,
        )

    /** Every success replaces [refresh], which then no longer works. */
    suspend fun renew(
        refresh: Secret,
        attempts: Int,
        pause: suspend (Duration) -> Unit = { delay(it) },
    ): TokenReply =
        grant(
            attempts,
            "grant_type" to "refresh_token",
            "refresh_token" to refresh.value,
            pause = pause,
        )

    private suspend fun grant(
        attempts: Int,
        vararg fields: Pair<String, String>,
        pause: suspend (Duration) -> Unit = { delay(it) },
    ): TokenReply {
        val body = mapOf(*fields, "client_id" to config.clientId)
        for (attempt in 1..attempts) {
            val wait =
                try {
                    return post(AUTHENTICATE, body).decoded()
                } catch (error: HttpException) {
                    if (error.status in 400..401 &&
                        error.code == "invalid_grant"
                    ) {
                        throw AuthFailure(Reason.InvalidGrant)
                    }
                    if (!error.isTransient) throw AuthFailure(Reason.Refused)
                    error.retryAfter
                } catch (_: IOException) {
                    null
                } catch (_: IllegalArgumentException) {
                    throw AuthFailure(Reason.Refused)
                } ?: attempt.seconds
            // Asking again earlier than the provider allows would only be turned down.
            if (attempt == attempts || wait > MAX_WAIT) break
            pause(wait)
        }
        throw AuthFailure(Reason.Unavailable)
    }

    /** Who the token belongs to. The Zeros account's ID isn't the provider's, so the email address ties the two. */
    suspend fun me(
        reply: TokenReply,
        expected: AccountKey?,
    ): MeResponse {
        val me = request("GET", "${config.api}/v1/me", reply.access).decoded<MeResponse>()
        val same =
            me.user.id.isNotEmpty() && (expected == null || me.user.id == expected.accountId) &&
                me.user.email.equals(reply.user.email, ignoreCase = true)
        if (!same) throw AuthFailure(Reason.Binding)
        return me
    }

    suspend fun revoke(
        access: Secret,
        scope: SignOutScope,
    ) {
        val name = WireJson.encodeToJsonElement(SignOutScope.serializer(), scope).toString().trim('"')
        post("${config.api}/auth/android-revoke", mapOf("scope" to name), access)
    }

    /** The deletion that this account waits for. Null when nothing can keep the account any more. */
    suspend fun scheduledDeletion(access: Secret): ScheduledDeletion? =
        request("GET", "${config.api}/v1/account/deletion", access)
            .decoded<DeletionReply>()
            .deletion
            ?.takeIf { it.state == "scheduled" }

    suspend fun restoreAccount(
        access: Secret,
        deletionId: String,
    ) {
        post("${config.api}/v1/account/deletion/restore", mapOf("requestId" to deletionId), access)
    }

    /** Asks up to twice with one new token, because a refusal of an older one proves nothing. */
    suspend fun confirmsRevocation(access: Secret): Boolean {
        repeat(2) {
            try {
                request("GET", "${config.api}/v1/auth/snapshot", access)
                return false
            } catch (error: HttpException) {
                if (error.status != 401) throw error
                when (error.code) {
                    "account_deleted" -> return true
                    "session_revoked" -> Unit
                    else -> throw AuthFailure(Reason.Unavailable)
                }
            }
        }
        return true
    }

    /** Sends [request] as this app. The reply can have any status. */
    suspend fun send(
        request: HttpRequest,
        access: Secret?,
    ): HttpResponse = transport.send(authorized(request, access))

    fun authorized(
        request: HttpRequest,
        access: Secret?,
    ): HttpRequest {
        val headers =
            buildMap {
                putAll(request.headers)
                put("X-Zeros-Client", config.clientHeader)
                if (access != null) put("Authorization", "Bearer ${access.value}")
            }
        return HttpRequest(request.method, request.url, headers, request.body, request.patience)
    }

    fun exception(response: HttpResponse): HttpException = response.exception(clock.instant())

    private suspend fun post(
        url: String,
        fields: Map<String, String>,
        access: Secret? = null,
    ): ByteArray = request("POST", url, access, WireJson.encodeToString(fields).encodeToByteArray())

    private suspend fun request(
        method: String,
        url: String,
        access: Secret?,
        body: ByteArray? = null,
    ): ByteArray {
        val headers =
            buildMap {
                put("Accept", "application/json")
                if (body != null) put("Content-Type", "application/json")
            }
        val response = send(HttpRequest(method, url, headers, body), access)
        if (response.isSuccess) return response.body
        val error = exception(response)
        throw error.failure() ?: error
    }

    private companion object {
        const val AUTHENTICATE = "https://api.workos.com/user_management/authenticate"
        val MAX_WAIT = 10.minutes
    }
}
