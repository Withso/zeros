package build.zeros.core.trouble

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import java.time.Instant

/** What was told beside the answer of a turn: why it failed, or a warning on the way. */
public data class TurnNotice(
    val id: String,
    val at: Instant,
    /** The turn, or work in its background, ended with it. Everything else is a warning. */
    val isFailure: Boolean,
    val code: String?,
    /** Words of the agent or the server. */
    val message: String,
    /** Null without evidence that the server vouches for. Then [message] is all there is. */
    val cause: Cause?,
    val retryAt: Instant?,
    /** The agent went on after it. */
    val isPast: Boolean,
) {
    public sealed interface Cause {
        /** Who runs the model. */
        public data class Provider(
            val agent: ServerValue<AgentId>?,
            val reason: ServerValue<Reason>,
            /** Whose login is missing, from the sender's point of view. */
            val loginRequiredFrom: ServerValue<LoginRequiredFrom>?,
        ) : Cause

        /** A tool that is connected in Customize. */
        public data class Tool(
            val serverId: String,
            val needsSignIn: Boolean,
        ) : Cause
    }

    @Serializable
    public enum class Reason {
        @SerialName("auth-required")
        AuthRequired,

        @SerialName("verification-required")
        VerificationRequired,

        /** A passing problem of the server, which no sign-in fixes. */
        @SerialName("credentials-unavailable")
        CredentialsUnavailable,

        @SerialName("rate-limited")
        RateLimited,

        @SerialName("session-expired")
        SessionExpired,

        @SerialName("model-unavailable")
        ModelUnavailable,

        @SerialName("provider-unavailable")
        ProviderUnavailable,

        @SerialName("creator-required")
        CreatorRequired,
    }

    @Serializable
    public enum class LoginRequiredFrom {
        @SerialName("self")
        Sender,

        @SerialName("creator")
        Creator,
    }

    /** Work in the background failed after the answer was complete. */
    internal val isOfBackground: Boolean
        get() = code == "claude-background-failed" || code == "claude-background-transport-closed"

    /** The provider lost its connection and tries again by itself. */
    internal val isRetry: Boolean
        get() = !isFailure && (code == "api_retry" || code == "connection_lost" || EARLIER_RETRY.containsMatchIn(id))

    internal companion object {
        /** Rows from before these notices had a code. */
        private val EARLIER_RETRY = Regex("^notice-(cursor|claude)-neterr-")
        private const val RECOVERED = "claude-background-recovered"

        fun of(
            turnId: String,
            rows: List<Row>,
        ): List<TurnNotice> {
            val lastOutput by lazy(LazyThreadSafetyMode.NONE) { rows.indexOfLast { it.isOutput && it.isOf(turnId) } }
            val lastWork by lazy(LazyThreadSafetyMode.NONE) {
                rows.indexOfLast { it.isOf(turnId) && (it.isWork || it.fields?.text("code") == RECOVERED) }
            }
            return rows.withIndex().filter { (_, row) -> row.message.kind == "error_notice" }.mapNotNull { (at, row) ->
                of(turnId, row)?.let { it.copy(isPast = at < if (it.isFailure) lastWork else lastOutput) }
            }
        }

        /** Null for a row that isn't of this turn, isn't for people, or isn't what it should be. */
        private fun of(
            turnId: String,
            row: Row,
        ): TurnNotice? {
            val fields = row.fields?.takeIf { !row.isAside && row.isOf(turnId) } ?: return null
            val severity = fields.text("severity")?.takeIf { it == "error" || it == "warning" } ?: return null
            val isRecoverable = fields.flag("recoverable") ?: return null
            val isOfOther = fields.has("turnFailure") && fields.part("turnFailure")?.text("turnId") != turnId
            if (isOfOther) return null
            val cloud = fields.part("cloud")
            return TurnNotice(
                id = row.message.id,
                at = row.at,
                isFailure = severity == "error" && !isRecoverable,
                code = fields.text("code"),
                message = fields.text("message") ?: return null,
                cause = cloud?.let(::cause),
                retryAt = fields.time("limitResetsAt") ?: cloud?.time("retryAt") ?: fields.time("retryAt"),
                isPast = false,
            )
        }

        private fun cause(cloud: JsonObject): Cause? =
            when (cloud.text("source")) {
                "provider" -> {
                    cloud.value<Reason>("reason")?.let {
                        Cause.Provider(cloud.value("provider"), it, cloud.value("loginRequiredFrom"))
                    }
                }

                "mcp" -> {
                    cloud.text("serverId")?.let { Cause.Tool(it, cloud.text("reason") == "sign-in-required") }
                }

                else -> {
                    null
                }
            }
    }
}
