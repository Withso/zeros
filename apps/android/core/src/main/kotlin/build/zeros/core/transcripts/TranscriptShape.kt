package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.ToolStatus
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/** Whether the Mac can read a saved message. If one field isn't as it should be, it takes the whole message as unknown. */
internal object TranscriptShape {
    fun isReadable(message: JsonObject): Boolean =
        !message.textOf("id").isNullOrEmpty() &&
            message["createdAt"].asNumber != null &&
            message.mayHaveNumbers("updatedAt") &&
            message.mayHaveTexts("parentToolId", "messageId") &&
            when (message.textOf("kind")) {
                "text" -> isText(message)
                "thinking" -> message.hasTexts("text")
                "tool" -> isTool(message)
                "question" -> isQuestion(message)
                "mode_switch" -> isModeSwitch(message)
                "subagent" -> isHelperMark(message)
                "error_notice" -> isNotice(message)
                else -> false
            }

    private fun isText(message: JsonObject) =
        message.hasTexts("text") &&
            message.isOneOf("role", "user", "agent", "thought", "system") &&
            message.mayHaveTexts("retryText", "steeredTurnId", "autoAction") &&
            message.mayHaveAll("attachments", ::isAttachment) &&
            message.mayHaveAll("segments", ::isSegment) &&
            message.mayHave("authRecovery") { it.hasTexts("text") } &&
            message.mayHave("recoveryFailure") { it.hasTexts("kind", "message") } &&
            message.mayHave("modelFallback", ::isFallback) &&
            message.mayHave("wakeupNotice") {
                it.mayHaveTexts("source", "reason") && it.mayHaveNumbers("scheduledFor")
            } &&
            message.mayHave("turnSummary", ::isTurnSummary) &&
            message.isPlainOrQuiet

    /** Here even null counts as wrong. */
    private val JsonObject.isPlainOrQuiet get() = "display" !in this || textOf("display") == "quiet"

    private fun isAttachment(attachment: JsonObject) =
        attachment.hasTexts("name", "mimeType") &&
            attachment.isOneOf("kind", "image", "text", "file") &&
            attachment.mayHaveTexts("thumbnailUri", "diskPath", "attachmentId") &&
            attachment.mayHaveNumbers("size") &&
            attachment.mayHave("group") { it.hasTexts("id", "name") }

    private fun isSegment(segment: JsonObject) =
        when (segment.textOf("type")) {
            "attachment" -> isAttachment(segment)
            "text" -> segment.hasTexts("text")
            "mention" -> segment.hasTexts("label", "path") && segment.isOneOf("kind", "file", "folder", "selection")
            else -> false
        }

    private fun isFallback(fallback: JsonObject) =
        fallback.isOneOf("provider", "claude", "codex", "cursor") &&
            fallback.hasTexts("toModel") &&
            fallback.mayHaveTexts("fromModel", "scope", "reason") &&
            fallback.mayHave("fromSettings", ::isModelSettings) &&
            fallback.mayHave("toSettings", ::isModelSettings)

    private fun isModelSettings(settings: JsonObject) =
        settings.mayHaveTexts("effort") && settings.valueOf("fast").let { it == null || it.isBoolean }

    private fun isTurnSummary(summary: JsonObject) =
        summary.mayHaveTexts("agentId", "summary", "stopReason", "status") &&
            summary.mayHaveNumbers("ord", "startedAt", "endedAt") &&
            summary.mayHaveAll("files") {
                it.hasTexts("path", "status") && it.hasNumbers("additions", "deletions") && it.mayHaveTexts("oldPath")
            } &&
            summary.mayHaveList("commits") { it.asText != null } &&
            summary.mayHave("usage", ::isUsage) &&
            summary.mayHave("run") { it.mayHaveTexts("model", "effort") && it.mayHaveNumbers("apiDurationMs") }

    private fun isUsage(usage: JsonObject) =
        usage.mayHaveNumbers(*TOKENS, "reasoningTokens", "totalCostUsd", "accountingVersion", "revision") &&
            usage.mayHaveTexts("costKind") &&
            usage.mayHaveAll("perModel") { it.hasTexts("model") && it.mayHaveNumbers(*TOKENS, "costUsd") }

    private fun isTool(message: JsonObject) =
        message.hasTexts("title", "toolCallId") &&
            ToolStatus.entries.any { it.wireName == message.textOf("status") } &&
            message.mayHaveTexts("toolKind", "nativeToolCallId", "mergeKey", "childSessionId") &&
            message.mayHaveAll("content", ::isToolContent) &&
            message.isPlainOrQuiet &&
            message.mayHaveAll("locations") { it.hasTexts("path") && it.mayHaveNumbers("line") } &&
            message.mayHaveAll("resourceLinks") { it.textOf("type") == "resource_link" && isContent(it) } &&
            message["rawOutput"].fields.mayHave("zerosQuestion", ::isAnswerRecord)

    private fun isToolContent(content: JsonObject) =
        when (content.textOf("type")) {
            "content" -> isContent(content["content"].fields)
            "diff" -> content.hasTexts("path", "newText") && content.mayHaveTexts("oldText")
            "terminal" -> content.hasTexts("terminalId")
            else -> false
        }

    private fun isContent(content: JsonObject): Boolean =
        when (content.textOf("type")) {
            "text" -> {
                content.hasTexts("text")
            }

            "image", "audio" -> {
                content.hasTexts("data", "mimeType")
            }

            "resource_link" -> {
                content.hasTexts("uri", "name") && content.mayHaveTexts("description", "mimeType", "title")
            }

            "resource" -> {
                val resource = content["resource"].fields
                resource.hasTexts("uri") && (resource.hasTexts("text") || resource.hasTexts("blob"))
            }

            else -> {
                false
            }
        }

    private fun isAnswerRecord(record: JsonObject) =
        record.isOneOf("outcome", "answered", "declined", "skipped") &&
            record.mayHaveTexts("summary") &&
            record.mayHaveAll("answers") { it.hasTexts("prompt", "value") }

    private fun isQuestion(message: JsonObject) =
        message.valueOf("questions") != null &&
            message.mayHaveAll("questions", ::isAsked) &&
            message.isOneOf("source", "native_dialog", "native_rpc", "native_tool", "inferred_from_text") &&
            message["blocking"].isBoolean

    private fun isAsked(question: JsonObject) =
        question.hasTexts("id", "prompt") &&
            question.isOneOf("inputType", "choice", "multi_choice", "text", "yesno") &&
            question.mayHaveTexts("header", "placeholder") &&
            question.mayHaveAll("options") {
                it.hasTexts("id", "label") && it.mayHaveTexts("description", "preview")
            } &&
            question.mayHave("answer") { answer ->
                answer.valueOf("selectedOptionIds") != null &&
                    answer.mayHaveList("selectedOptionIds") { it.asText != null } &&
                    answer.mayHaveTexts("freeText")
            }

    private fun isModeSwitch(message: JsonObject) =
        message.hasTexts("from", "to") &&
            message.isOneOf("axis", "phase", "permission", "tier") &&
            message.isOneOf("source", "user", "agent") &&
            message.mayHaveTexts("reason")

    private fun isHelperMark(message: JsonObject) =
        message.hasTexts("subagentId", "parentToolId") &&
            message.isOneOf("marker", "start", "end") &&
            message.mayHaveTexts("description", "summary")

    private fun isNotice(message: JsonObject) =
        message.hasTexts("message") &&
            message.isOneOf("severity", "warning", "error") &&
            message["recoverable"].isBoolean &&
            message.mayHaveTexts("code", "failureKind", "failureReason", "rawMessage")

    private val JsonElement?.isBoolean: Boolean
        get() = this is JsonPrimitive && !isString && booleanOrNull != null

    private fun JsonObject.hasTexts(vararg names: String) = names.all { textOf(it) != null }

    private fun JsonObject.hasNumbers(vararg names: String) = names.all { this[it].asNumber != null }

    private fun JsonObject.isOneOf(
        name: String,
        vararg values: String,
    ) = textOf(name) in values

    private fun JsonObject.mayHaveTexts(vararg names: String) = names.all { valueOf(it) == null || textOf(it) != null }

    private fun JsonObject.mayHaveNumbers(vararg names: String) =
        names.all { valueOf(it) == null || this[it].asNumber != null }

    private fun JsonObject.mayHave(
        name: String,
        isRight: (JsonObject) -> Boolean,
    ) = when (val value = valueOf(name)) {
        null -> true
        is JsonObject -> isRight(value)
        else -> false
    }

    private fun JsonObject.mayHaveList(
        name: String,
        isRight: (JsonElement) -> Boolean,
    ) = when (val value = valueOf(name)) {
        null -> true
        is JsonArray -> value.all(isRight)
        else -> false
    }

    private fun JsonObject.mayHaveAll(
        name: String,
        isRight: (JsonObject) -> Boolean,
    ) = mayHaveList(name) { it is JsonObject && isRight(it) }

    private val TOKENS = arrayOf("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")
}
