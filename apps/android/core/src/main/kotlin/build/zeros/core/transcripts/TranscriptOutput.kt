package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptPatterns.LINE_BREAK
import build.zeros.core.transcripts.TranscriptPatterns.SPACE
import build.zeros.core.transcripts.TranscriptPatterns.WORD_EDGE
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What a step got or answered, as text. Never a picture or a sound, which would only be a long row of letters. */
internal fun JsonElement?.asTranscriptText(): String =
    when (this) {
        null, JsonNull -> ""
        is JsonPrimitive -> if (isString) content else toPlainText()
        is JsonArray -> readableItems()
        is JsonObject -> if (isEmpty()) "" else toReadableJson().let { if (hasBinary(it)) BINARY else it }
    }

/** The texts in a list that can hold anything. */
internal fun JsonArray.readableItems(): String =
    mapNotNull { item ->
        val fields = item.fields
        (item.asText ?: fields.textOf("text")?.ifEmpty { null } ?: fields.textOf("output"))?.ifEmpty { null }
    }.joinToString("\n")

/** What the agent saw as the answer of a step. Its texts count before everything else, as in the chat. */
internal fun Tool.outputText(): String {
    val parts = content.mapNotNull { contentText(it).ifEmpty { null } }
    val answer =
        withoutInstructions(parts.joinToString("\n")).ifEmpty {
            withoutInstructions(output.withoutAnswers().asTranscriptText())
        }
    val texts = mutableListOf(answer)
    for (link in links.map(::blockText)) if (link !in parts && link !in texts) texts += link
    return texts.filter { it.isNotEmpty() }.joinToString("\n")
}

private fun contentText(content: JsonObject): String =
    when (content.textOf("type")) {
        "content" -> blockText(content["content"].fields)

        "diff" -> "--- ${content.textOf("path")}\n${content.textOf("newText")}"

        // A terminal has no text of its own.
        else -> ""
    }

private fun blockText(block: JsonObject): String =
    when (val type = block.textOf("type")) {
        "text" -> {
            block.textOf("text").orEmpty()
        }

        "resource_link" -> {
            "[${block.textOf("name")}](${block.textOf("uri")})"
        }

        "resource" -> {
            val resource = block["resource"].fields
            resource["text"]?.asTranscriptText() ?: "[binary resource ${resource.textOf("uri")}]"
        }

        else -> {
            "[$type: ${block.textOf("mimeType")}]"
        }
    }

/** A transcript writes the person's answers in words of its own. */
private fun JsonElement?.withoutAnswers(): JsonElement? =
    if (this is JsonObject && ANSWERS in this) JsonObject(this - ANSWERS) else this

internal const val ANSWERS = "zerosQuestion"

/** Without what agent programs tell their model in the answer of a step, with private names and places in it. */
private fun withoutInstructions(text: String): String {
    val rest =
        text.split(REMINDER).let { parts ->
            parts.first() + parts.drop(1).joinToString("") { afterReminder(it) }
        }
    val lines =
        if (INSTRUCTION.containsMatchIn(rest)) {
            rest.split("\n").filterNot { INSTRUCTION.containsMatchIn(it) }.joinToString("\n")
        } else {
            rest
        }
    return lines.trimmed()
}

private fun afterReminder(text: String) = text.substringAfter("</system-reminder>", missingDelimiterValue = "")

private const val REMINDER = "<system-reminder>"
private const val BINARY = "[binary payload omitted]"

private fun hasBinary(json: String) = BINARY_FIELD.containsMatchIn(json)

private val BINARY_FIELD = Regex(""""(?:data|blob|base64)"$SPACE*:$SPACE*"[A-Za-z0-9+/=\\]{200,}"""")

private val INSTRUCTION =
    Regex(
        "(?:^|$LINE_BREAK)(?:Async agent launched successfully$WORD_EDGE|agentId:|output_file:|" +
            "The agent is working in the background$WORD_EDGE|Do not duplicate this agent's work$WORD_EDGE|" +
            "Do NOT Read or tail this file$WORD_EDGE)",
    )
