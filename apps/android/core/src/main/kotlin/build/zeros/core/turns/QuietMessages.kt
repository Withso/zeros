package build.zeros.core.turns

import kotlinx.serialization.json.JsonObject

/**
 * If a saved message is bookkeeping of an agent's program that no app shows (`isQuietTranscriptNotice` in
 * the shared protocol). The oldest rows don't say so themselves, their id or their words do.
 */
internal fun JsonObject.isQuiet(): Boolean {
    val fallback = this["modelFallback"].fields
    val isByAgent = this["kind"].string == "text" && this["role"].string in setOf("agent", "assistant")
    if (isByAgent && fallback?.get("provider").string == "claude") {
        return fallback?.get("reason").string != "refusal" &&
            (this["display"].string == "quiet" || fallback?.get("scope").string != "session")
    }
    return this["display"].string == "quiet" ||
        when (this["kind"].string) {
            "error_notice" -> isQuietNotice()
            "tool" -> this["toolKind"].string == "other" && isQuietTool()
            "text" -> isByAgent && isQuietText()
            else -> false
        }
}

private fun JsonObject.isQuietNotice(): Boolean {
    val id = this["id"].string.orEmpty()
    return codexAdvice.matches(id) ||
        this["code"].string == "mcp_startup_status" ||
        (id.startsWith("notice-claude-feedback-") && claudeFeedback.containsMatchIn(this["message"].string.orEmpty()))
}

private fun JsonObject.isQuietTool(): Boolean {
    val title = this["title"].string
    val nativeId = this["nativeToolCallId"].string
    val input = this["rawInput"].fields
    val output = this["rawOutput"].fields
    if (title == "hookPrompt" && nativeId != null) {
        return input?.get("type").string == "hookPrompt" && input?.get("id").string == nativeId
    }
    if (!nativeId.isNullOrEmpty()) return false
    val hook = input?.get("eventName").string
    return when {
        title == "Model verification" -> {
            this["toolCallId"].string.orEmpty().startsWith("model-verification-") &&
                output?.get("verifications").elements != null
        }

        title == "Import agent configuration" -> {
            input?.get("importId").string != null && output?.get("results").elements != null
        }

        else -> {
            hook != null &&
                title == "Hook · $hook" &&
                this["status"].string != "failed" &&
                output?.get("status").string !in setOf("blocked", "failed", "stopped")
        }
    }
}

private fun JsonObject.isQuietText(): Boolean {
    val fallback = this["modelFallback"].fields
    if (fallback?.get("provider").string == "codex") {
        return fallback?.get("reason").string == "unknown" && fallback?.get("scope").string == "local"
    }
    if (this["phase"].string != "commentary") return false
    val text = this["text"].string.orEmpty()
    val messageId = this["messageId"].string ?: this["id"].string.orEmpty()
    return (messageId.startsWith("claude-feedback-") && claudeFeedback.containsMatchIn(text)) ||
        (!this["parentToolId"].string.isNullOrEmpty() && text in cursorGaps)
}

private val codexAdvice = Regex("notice-.+-(?:warning|guardianWarning|configWarning|deprecationNotice)-\\d+")

private val claudeFeedback =
    Regex(
        "^(?:Hook [^\\n]+ failed\\.|(?:" +
            listOf(
                "Installing Claude plugins…",
                "Claude plugin installation finished\\.",
                "Claude authentication (?:is in progress|finished)\\.",
                "Claude is (?:using extra usage|nearing its usage limit)\\.",
                "Claude usage is available again\\.",
                "Claude could not (?:persist some session files|synchronize its session details)\\.",
                ".+ completed its external request\\.",
            ).joinToString("|") +
            ")\\z)",
    )

private val cursorGaps =
    setOf("Subagent details were truncated.", "Some subagent details could not be loaded.")
