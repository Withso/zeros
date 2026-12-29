package build.zeros.core.turns

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

/**
 * If a saved message has every field in the form that all apps agreed on (`isStoredMessageShape` in
 * the shared protocol). Anything else is from a newer version or broken, and nobody guesses what it means.
 */
internal fun JsonObject.hasSavedShape(): Boolean =
    has("id") { !it.string.isNullOrEmpty() } &&
        has("createdAt", ::isNumber) &&
        mayHave("updatedAt", ::isNumber) &&
        mayHaveStrings("parentToolId", "messageId") &&
        when (this["kind"].string) {
            "text" -> isText()
            "thinking" -> hasStrings("text")
            "tool" -> isTool()
            "question" -> isQuestion()
            "mode_switch" -> isSwitch()
            "subagent" -> isHelperMark()
            "error_notice" -> isNotice()
            "unknown" -> "rawPayload" in this && mayHaveFields("userTurn") { it.mayHaveStrings("steeredTurnId") }
            else -> false
        }

private fun JsonObject.isText(): Boolean =
    hasStrings("text") &&
        // Older rows say "assistant".
        hasOneOf("role", "user", "agent", "assistant", "thought", "system") &&
        mayHaveList("attachments", ::isAttachment) &&
        mayHaveList("segments", ::isSegment) &&
        mayHaveStrings("retryText", "steeredTurnId", "autoAction") &&
        mayHaveFields("authRecovery") { it.hasStrings("text") } &&
        mayHaveFields("recoveryFailure") { it.hasStrings("kind", "message") } &&
        mayHaveFields("modelFallback") { it.isFallback() } &&
        mayBeQuiet() &&
        mayHaveFields("wakeupNotice") { it.mayHaveStrings("source", "reason") && it.mayHaveNumbers("scheduledFor") } &&
        mayHaveFields("turnSummary") { it.isSummary() } &&
        mayHaveFields("localFrom") { it.isOtherChat() } &&
        mayHaveFields("localNote") { it.isOtherChat() }

private fun isAttachment(value: JsonElement): Boolean {
    val fields = value.fields ?: return false
    return fields.hasStrings("name", "mimeType") &&
        fields.hasOneOf("kind", "image", "text", "file") &&
        fields.mayHaveStrings("thumbnailUri", "diskPath", "attachmentId") &&
        fields.mayHaveNumbers("size") &&
        fields.mayHaveFields("group") { it.hasStrings("id", "name") }
}

private fun isSegment(value: JsonElement): Boolean {
    val fields = value.fields ?: return false
    return when (fields["type"].string) {
        "attachment" -> isAttachment(fields)
        "text" -> fields.hasStrings("text")
        "mention" -> fields.hasStrings("label", "path") && fields.hasOneOf("kind", "file", "folder", "selection")
        else -> false
    }
}

private fun JsonObject.isFallback(): Boolean =
    hasOneOf("provider", "claude", "codex", "cursor") &&
        hasStrings("toModel") &&
        mayHaveStrings("fromModel", "scope", "reason") &&
        listOf("fromSettings", "toSettings").all { key ->
            mayHaveFields(key) { it.mayHaveStrings("effort") && it.mayHave("fast") { fast -> fast.flag != null } }
        }

private fun JsonObject.isSummary(): Boolean =
    mayHaveStrings("agentId", "summary", "stopReason", "status") &&
        mayHaveNumbers("ord", "startedAt", "endedAt") &&
        mayHaveList("files") { file ->
            file.fields?.let {
                it.hasStrings("path", "status") &&
                    it.has("additions", ::isNumber) &&
                    it.has("deletions", ::isNumber) &&
                    it.mayHaveStrings("oldPath")
            } == true
        } &&
        mayHaveList("commits") { it.string != null } &&
        mayHaveFields("usage") { it.isUsage() } &&
        mayHaveFields("run") { it.mayHaveStrings("model", "effort") && it.mayHaveNumbers("apiDurationMs") }

private fun JsonObject.isUsage(): Boolean =
    mayHaveNumbers(*TOKENS, "reasoningTokens", "totalCostUsd", "accountingVersion", "revision") &&
        mayHaveStrings("costKind") &&
        mayHaveList("perModel") { model ->
            model.fields?.let { it.hasStrings("model") && it.mayHaveNumbers(*TOKENS, "costUsd") } == true
        }

private fun JsonObject.isOtherChat(): Boolean =
    hasStrings("chatId", "title", "link") &&
        mayHaveStrings("agentId", "status", "cardId", "cardKind", "cardTitle")

private fun JsonObject.isTool(): Boolean =
    hasStrings("title", "toolCallId") &&
        hasOneOf("status", "pending", "in_progress", "completed", "failed") &&
        mayHaveStrings("toolKind", "nativeToolCallId", "mergeKey", "childSessionId") &&
        mayHaveList("content", ::isToolContent) &&
        mayBeQuiet() &&
        mayHaveList("locations") { place ->
            place.fields?.let { it.hasStrings("path") && it.mayHaveNumbers("line") } == true
        } &&
        mayHaveList("resourceLinks") { it.fields?.get("type").string == "resource_link" && isContent(it) } &&
        hasRightReply()

private fun isToolContent(value: JsonElement): Boolean {
    val fields = value.fields ?: return false
    return when (fields["type"].string) {
        "content" -> fields.has("content", ::isContent)
        "diff" -> fields.hasStrings("path", "newText") && fields.mayHaveStrings("oldText")
        "terminal" -> fields.hasStrings("terminalId")
        else -> false
    }
}

private fun isContent(value: JsonElement): Boolean {
    val fields = value.fields ?: return false
    return when (fields["type"].string) {
        "text" -> {
            fields.hasStrings("text")
        }

        "image", "audio" -> {
            fields.hasStrings("data", "mimeType")
        }

        "resource_link" -> {
            fields.hasStrings("uri", "name") && fields.mayHaveStrings("description", "mimeType", "title")
        }

        "resource" -> {
            val resource = fields["resource"].fields
            resource != null &&
                resource.hasStrings("uri") &&
                (resource.hasStrings("text") || resource.hasStrings("blob"))
        }

        else -> {
            false
        }
    }
}

/** What a person answered to a question of the agent. */
private fun JsonObject.hasRightReply(): Boolean {
    val output = this["rawOutput"].fields ?: return true
    return output.mayHaveFields("zerosQuestion") { reply ->
        reply.hasOneOf("outcome", "answered", "declined", "skipped") &&
            reply.mayHaveStrings("summary") &&
            reply.mayHaveList("answers") { it.fields?.hasStrings("prompt", "value") == true }
    }
}

private fun JsonObject.isQuestion(): Boolean =
    has("questions") { questions -> questions.elements?.all(::isOneQuestion) == true } &&
        hasOneOf("source", "native_dialog", "native_rpc", "native_tool", "inferred_from_text") &&
        has("blocking") { it.flag != null }

private fun isOneQuestion(value: JsonElement): Boolean {
    val fields = value.fields ?: return false
    return fields.hasStrings("id", "prompt") &&
        fields.hasOneOf("inputType", "choice", "multi_choice", "text", "yesno") &&
        fields.mayHaveStrings("header", "placeholder") &&
        fields.mayHaveList("options") { option ->
            option.fields?.let { it.hasStrings("id", "label") && it.mayHaveStrings("description", "preview") } == true
        } &&
        fields.mayHaveFields("answer") { answer ->
            answer.has("selectedOptionIds") { ids -> ids.elements?.all { it.string != null } == true } &&
                answer.mayHaveStrings("freeText")
        }
}

private fun JsonObject.isSwitch(): Boolean =
    hasStrings("from", "to") &&
        hasOneOf("axis", "phase", "permission", "tier") &&
        hasOneOf("source", "user", "agent") &&
        mayHaveStrings("reason")

private fun JsonObject.isHelperMark(): Boolean =
    hasStrings("subagentId", "parentToolId") &&
        hasOneOf("marker", "start", "end") &&
        mayHaveStrings("description", "summary")

private fun JsonObject.isNotice(): Boolean =
    hasStrings("message") &&
        hasOneOf("severity", "warning", "error") &&
        has("recoverable") { it.flag != null } &&
        mayHaveStrings("code", "failureKind", "failureReason", "rawMessage")

private fun isNumber(value: JsonElement): Boolean = value.number != null

private fun JsonObject.has(
    key: String,
    isRight: (JsonElement) -> Boolean,
): Boolean = this[key]?.let(isRight) == true

private fun JsonObject.hasStrings(vararg keys: String): Boolean = keys.all { this[it].string != null }

private fun JsonObject.hasOneOf(
    key: String,
    vararg values: String,
): Boolean = this[key].string in values

private fun JsonObject.mayHave(
    key: String,
    isRight: (JsonElement) -> Boolean,
): Boolean = this[key].let { it == null || it is JsonNull || isRight(it) }

private fun JsonObject.mayHaveStrings(vararg keys: String): Boolean =
    keys.all { key -> mayHave(key) { it.string != null } }

private fun JsonObject.mayHaveNumbers(vararg keys: String): Boolean = keys.all { key -> mayHave(key, ::isNumber) }

private fun JsonObject.mayHaveFields(
    key: String,
    isRight: (JsonObject) -> Boolean,
): Boolean = mayHave(key) { value -> value.fields?.let(isRight) == true }

private fun JsonObject.mayHaveList(
    key: String,
    isRight: (JsonElement) -> Boolean,
): Boolean = mayHave(key) { value -> value.elements?.all(isRight) == true }

private fun JsonObject.mayBeQuiet(): Boolean = "display" !in this || this["display"].string == "quiet"

private val TOKENS = arrayOf("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")
