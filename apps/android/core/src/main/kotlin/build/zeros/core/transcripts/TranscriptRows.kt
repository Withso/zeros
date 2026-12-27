package build.zeros.core.transcripts

import build.zeros.core.WireJson
import build.zeros.core.chat.Message
import build.zeros.core.transcripts.TranscriptEntry.Asked
import build.zeros.core.transcripts.TranscriptEntry.Failure
import build.zeros.core.transcripts.TranscriptEntry.HelperMark
import build.zeros.core.transcripts.TranscriptEntry.Notice
import build.zeros.core.transcripts.TranscriptEntry.Origin
import build.zeros.core.transcripts.TranscriptEntry.Question
import build.zeros.core.transcripts.TranscriptEntry.Role
import build.zeros.core.transcripts.TranscriptEntry.Text
import build.zeros.core.transcripts.TranscriptEntry.Thinking
import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptEntry.ToolStatus
import build.zeros.core.transcripts.TranscriptEntry.Unknown
import build.zeros.core.transcripts.TranscriptEntry.Wakeup
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** Reads saved messages as the Mac does. */
internal object TranscriptRows {
    /** Null for what no chat ever shows. */
    fun entry(row: Message): TranscriptEntry? {
        val payload =
            try {
                WireJson.parseToJsonElement(row.payload).fields
            } catch (_: IllegalArgumentException) {
                JsonObject(emptyMap())
            }
        val isThis = payload.textOf("id") == row.id && payload.textOf("kind") == row.kind
        if (!isThis || !TranscriptShape.isReadable(payload)) return unknown(row, payload, isThis)
        val origin =
            Origin(
                row.id,
                payload.nameOf("turnId"),
                payload.textOf("parentToolId"),
                payload.textOf("display") == "quiet",
            )
        return when (row.kind) {
            "text" -> text(origin, payload)
            "thinking" -> Thinking(origin, payload.textOf("text").orEmpty(), payload.isYes("redacted"))
            "tool" -> tool(origin, payload).withFallback()
            "question" -> Question(origin, payload.objects("questions").map(::asked))
            "subagent" -> HelperMark(origin)
            "error_notice" -> notice(origin, payload)
            else -> null
        }
    }

    private fun unknown(
        row: Message,
        payload: JsonObject,
        isThis: Boolean,
    ) = Unknown(
        Origin(row.id, parentToolId = payload.textOf("parentToolId")),
        isPrompt = isThis && row.kind == "text" && payload.textOf("role") == "user",
        steeredTurnId = payload.textOf("steeredTurnId"),
    )

    private fun text(
        origin: Origin,
        payload: JsonObject,
    ): Text? {
        // The agent took it back, or an old version only noted there that the session went on.
        if (payload.isYes("retracted") || payload.isYes("resumeBoundary")) return null
        val role = Role.entries.first { it.name.lowercase() == payload.textOf("role") }
        val text = payload.textOf("text").orEmpty()
        return Text(
            origin = origin,
            role = role,
            text = if (role == Role.User && payload.textOf("retryText") == null) text.withoutHandoff() else text,
            phase = payload.textOf("phase"),
            messageId = payload.textOf("messageId"),
            isRedacted = payload.isYes("redacted"),
            attachments = payload.objects("attachments").map { "${it.textOf("name")} (${it.textOf("mimeType")})" },
            request = payload.textOf("retryText")?.withoutHandoff(text),
            action = payload.textOf("autoAction"),
            steeredTurnId = payload.textOf("steeredTurnId"),
            hasMissedSignIn = payload.valueOf("authRecovery") != null,
            fallback = (payload.valueOf("modelFallback") as? JsonObject)?.let(TranscriptFallback::of),
            wakeup =
                (payload.valueOf("wakeupNotice") as? JsonObject)?.let {
                    Wakeup(it.textOf("source"), it.textOf("reason"), it["scheduledFor"].asNumber)
                },
        )
    }

    private fun tool(
        origin: Origin,
        payload: JsonObject,
    ) = Tool(
        origin = origin,
        callId = payload.textOf("toolCallId").orEmpty(),
        nativeCallId = payload.textOf("nativeToolCallId"),
        title = payload.textOf("title").orEmpty(),
        kind = payload.textOf("toolKind"),
        status = ToolStatus.entries.first { it.wireName == payload.textOf("status") },
        content = payload.objects("content"),
        links = payload.objects("resourceLinks"),
        input = payload.valueOf("rawInput"),
        output = payload.valueOf("rawOutput"),
        hasOwnSession = !payload.textOf("childSessionId").isNullOrEmpty(),
    )

    /** Older cloud computers saved a change of the model as a step. The chat says it in a sentence, as for a new one. */
    private fun Tool.withFallback(): TranscriptEntry {
        if (kind != "model_switch" || origin.isMarkedQuiet) return this
        val fallback = TranscriptFallback.ofStep(input.fields, !parentToolId.isNullOrEmpty()) ?: return this
        return Text(
            origin = Origin(id, parentToolId = parentToolId),
            role = Role.Agent,
            text = fallback.sentence,
            phase = "commentary",
            fallback = fallback,
        )
    }

    private fun asked(question: JsonObject): Asked {
        val answer = question["answer"].fields
        val options = question.objects("options")
        val picked =
            answer.list("selectedOptionIds").map { id ->
                options.firstOrNull { it.textOf("id") == id.asText }?.textOf("label") ?: id.asText
            }
        val all = (picked + answer.textOf("freeText")).filterNot { it.isNullOrEmpty() }
        return Asked(question.textOf("prompt").orEmpty(), all.joinToString(", "))
    }

    private fun notice(
        origin: Origin,
        payload: JsonObject,
    ) = Notice(
        origin = origin,
        isError = payload.textOf("severity") == "error",
        message = payload.textOf("message").orEmpty(),
        code = payload.textOf("code"),
        isRecoverable = payload.isYes("recoverable"),
        failure =
            payload.valueOf("turnFailure")?.fields?.let { Failure(it.nameOf("turnId"), it.nameOf("kind")) },
        failureKind = payload.textOf("failureKind"),
        cloud = payload.valueOf("cloud"),
    )

    private fun JsonObject.list(name: String): List<JsonElement> = (this[name] as? JsonArray).orEmpty()

    private fun JsonObject.objects(name: String): List<JsonObject> = list(name).filterIsInstance<JsonObject>()
}
