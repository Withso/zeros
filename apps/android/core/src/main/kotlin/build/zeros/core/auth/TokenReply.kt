package build.zeros.core.auth

import build.zeros.core.WireJson
import build.zeros.core.auth.AuthFailure.Reason
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Base64

private const val MAX_TOKEN_LENGTH = 65_536

@Serializable
internal class TokenReply(
    @SerialName("access_token") val access: Secret,
    @SerialName("refresh_token") val refresh: Secret,
    val user: User,
    /** How the person signed in. A refresh may leave it out. */
    @SerialName("authentication_method") val method: String? = null,
) {
    @Serializable
    class User(
        val id: String,
        val email: String,
        @SerialName("email_verified") val emailVerified: Boolean,
    )

    /** Read for scheduling and to compare identities. Only the server decides what the token opens. */
    @Serializable
    class Claims(
        @SerialName("sub") val subject: String,
        @SerialName("sid") val sessionId: String,
        @SerialName("client_id") val clientId: String,
        @SerialName("exp") val expiresAt: Double,
    )

    fun claims(config: AuthConfig): Claims {
        val claims = decodedClaims()
        val valid =
            claims != null && claims.clientId == config.clientId && claims.subject == user.id &&
                claims.sessionId.isNotEmpty() && refresh.value.isNotEmpty() && user.id.isNotEmpty() &&
                user.email.isNotEmpty() && user.emailVerified
        if (!valid) throw AuthFailure(Reason.Binding)
        return claims
    }

    private fun decodedClaims(): Claims? {
        val parts = access.value.split(".")
        if (access.value.length > MAX_TOKEN_LENGTH || parts.size != 3 || parts.any { it.isEmpty() }) return null
        return try {
            WireJson.decodeFromString(Base64.getUrlDecoder().decode(parts[1]).decodeToString())
        } catch (_: IllegalArgumentException) {
            null
        }
    }
}

@Serializable
internal class DeletionReply(
    val deletion: ScheduledDeletion?,
)

@Serializable
internal class ScheduledDeletion(
    val id: String,
    val state: String,
    /** From then on nothing brings the account back. */
    val purgeAfter: String,
)

internal inline fun <reified T> ByteArray.decoded(): T = WireJson.decodeFromString(decodeToString())
