package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.Notice
import build.zeros.core.transcripts.TranscriptPatterns.SPACE
import build.zeros.core.transcripts.TranscriptPatterns.WORD_EDGE
import build.zeros.core.transcripts.TranscriptPatterns.anyCase
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** The Mac's words for a turn that failed. */
internal object TranscriptFailureWords {
    /** Null if there is nothing to say. */
    fun of(notice: Notice): String? {
        val organization = ORGANIZATION[notice.code]
        val said = organization ?: notice.message.ifEmpty { return null }
        val cloud = cloudCause(notice.cloud)
        val policy = CODEX_POLICY[notice.code]
        return when {
            policy != null && cloud?.provider in setOf(null, "codex") -> {
                policy
            }

            NO_SUBSCRIPTION.containsMatchIn(notice.message) -> {
                "Claude subscription access is turned off for your organization\n" +
                    "Use an Anthropic API key, or ask your admin to turn it on."
            }

            BAD_KEY.containsMatchIn(notice.message) -> {
                "The provider rejected your API key\nUpdate your API key in provider settings, then retry."
            }

            isOutage(notice, cloud, isAboutOrganization = organization != null) -> {
                failureLine(notice.message).substringBefore('\n').ifEmpty { line(said) }.take(LONGEST)
            }

            else -> {
                (cloud?.words ?: line(said)).take(LONGEST)
            }
        }
    }

    private fun line(message: String) = failureLine(message).ifEmpty { "The provider could not complete the request." }

    /** An error of the agent's server that trying again may get past, not one of the sign-in, the model or a limit. */
    private fun isOutage(
        notice: Notice,
        cloud: CloudCause?,
        isAboutOrganization: Boolean,
    ): Boolean {
        val kind = if (notice.code == CONNECTION_CLOSED) null else notice.failure?.kind ?: notice.failureKind
        val ofAgent = cloud?.takeIf { it.provider != null }?.reason
        val needsSignIn = (kind == SIGN_IN || ofAgent == SIGN_IN) && !isAboutOrganization
        val lacksModel =
            kind == NO_MODEL || ofAgent == NO_MODEL || MODEL_CLOSED.containsMatchIn(notice.message)
        return !needsSignIn && !lacksModel && kind != "rate-limited" &&
            '{' in notice.message && SERVER_ERROR.containsMatchIn(notice.message)
    }

    private class CloudCause(
        /** Null if it was about a connected tool. */
        val provider: String?,
        val reason: String,
        val words: String,
    )

    /** Null for a cause that isn't exactly as the Mac knows it. */
    private fun cloudCause(cause: JsonElement?): CloudCause? {
        val fields = cause.fields
        val reason = fields.textOf("reason").orEmpty()
        return when (fields.textOf("source")) {
            "provider" -> {
                val provider = fields.textOf("provider")
                val isKnown =
                    fields.hasOnly("source", "provider", "reason", "retryAt", "loginRequiredFrom") &&
                        provider in setOf("claude", "codex", "cursor") &&
                        (
                            "retryAt" !in fields ||
                                fields["retryAt"].asNumber.let { it != null && it in TIMES && it % 1 == 0.0 }
                        ) &&
                        (
                            "loginRequiredFrom" !in fields ||
                                fields.textOf("loginRequiredFrom") in setOf("self", "creator")
                        )
                AGENT_CAUSES[reason]?.takeIf { isKnown }?.let { CloudCause(provider, reason, it) }
            }

            "mcp" -> {
                val isKnown =
                    fields.hasOnly("source", "serverId", "reason") && UUID.matches(fields.textOf("serverId").orEmpty())
                TOOL_CAUSES[reason]?.takeIf { isKnown }?.let { CloudCause(null, reason, it) }
            }

            else -> {
                null
            }
        }
    }

    private fun JsonObject.hasOnly(vararg names: String) = keys.all { it in names }

    private val AGENT_CAUSES =
        mapOf(
            SIGN_IN to "The provider rejected its credentials. Reconnect the provider account, then try again.",
            "verification-required" to
                "The provider requires account verification. Check the provider account before trying again.",
            "credentials-unavailable" to
                "The cloud provider connection is unavailable. Zeros is waiting for renewed credentials.",
            "rate-limited" to "The provider's usage or rate limit was reached. Try again later.",
            "session-expired" to
                "The provider session is no longer available. Start a new session to continue.",
            NO_MODEL to "This model is unavailable for the provider account. Choose another model.",
            "provider-unavailable" to
                "The provider could not be reached or is temporarily unavailable. Try again later.",
            "creator-required" to "This workspace has no Creator. An admin can reassign it.",
        )

    private val TOOL_CAUSES =
        mapOf(
            "sign-in-required" to "This MCP server requires sign-in. Connect the server to continue.",
            "sign-in-refused" to
                "Access to this MCP server was refused. Check the server connection and account permissions.",
            "server-error" to "The MCP server could not complete the request. Retry the server connection.",
            "unreachable" to "The MCP server connection is unavailable. Retry when it is reachable.",
            "removed" to "This MCP server was removed in Customize, so the agent can’t use it here.",
        )

    private val ORGANIZATION =
        mapOf(
            "org_config_required_unavailable" to
                "Claude couldn't load your organization's required settings. Check your connection, then retry.",
            "org_config_refused" to
                "Your organization's Claude settings were refused for this sign-in. Sign in again or ask your " +
                "administrator.",
        )

    private val CODEX_POLICY =
        mapOf(
            "bioPolicy" to "Codex blocked this request under its biological safety policy. Revise the request.",
            "inferenceHookDenied" to "A policy hook denied this request. Review the configured policy.",
            "apiKeySpendLimitExceeded" to "This API key reached its spending limit. Review the key’s budget.",
            "projectSpendLimitExceeded" to "This project reached its spending limit. Review the project budget.",
            "organizationSpendLimitExceeded" to
                "This organization reached its spending limit. Review the organization budget.",
            "gatewaySpendLimitExceeded" to
                "This model gateway reached its spending limit. Review the gateway’s budget.",
        )

    private const val NO_MODEL = "model-unavailable"
    private const val CONNECTION_CLOSED = "claude-background-transport-closed"
    private const val LONGEST = 8000
    private val TIMES = 0.0..9_007_199_254_740_991.0
    private val NO_SUBSCRIPTION =
        anyCase("your organization has disabled Claude subscription access for Claude Code")
    private const val BAD = "(?:invalid|incorrect|expired|missing|revoked)"
    private val BAD_KEY =
        anyCase(
            "$WORD_EDGE$BAD (?:[A-Za-z0-9_-]+ )?API key$WORD_EDGE|" +
                "${WORD_EDGE}API key (?:is |was )?$BAD$WORD_EDGE",
        )
    private val MODEL_CLOSED = anyCase("(?:does not have|don't have|no) access to (?:the )?model$WORD_EDGE")
    private val SERVER_ERROR =
        anyCase("(?:API Error$WORD_EDGE|unexpected status|HTTP)$SPACE*:?$SPACE*[45][0-9][0-9]$WORD_EDGE")
    private val UUID =
        Regex(
            "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|" +
                "0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12}",
        )
}
