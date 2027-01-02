package build.zeros.core.turns

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What a call gave back, without the envelope that each agent's program puts around it. */
internal class CallOutput(
    val text: String,
    val exitCode: Int?,
    /** In milliseconds, as measured by the agent's program. */
    val duration: Long?,
    /** The program's own word for how it ended, for example `declined`. */
    val ending: String?,
)

internal fun Entry.Call.output(): CallOutput {
    val envelope = rawOutput.commandResult()
    val printed =
        envelope?.words("output")
            ?: envelope?.let { listOfNotNull(it.words("stdout"), it.words("stderr")).joinToString("\n") }.orEmpty()
    val text =
        printed
            .ifBlank { rawOutput.string.orEmpty() }
            .ifBlank { textOf(content) }
            .ifBlank { if (envelope == null) rawOutput.readableText().orEmpty() else "" }
    val ending = envelope?.get("status").string ?: rawOutput.fields?.get("status").string
    // Claude has no field for the code. A command that failed says it in its first line.
    val spoken = if (kind == "execute" && status == Entry.Call.Status.Failed) SPOKEN_CODE.find(text) else null
    return CallOutput(
        text = if (spoken == null) text else text.substring(spoken.range.last + 1),
        exitCode = envelope?.get("exitCode").int ?: spoken?.groupValues?.get(1)?.toIntOrNull(),
        duration = (envelope?.get("durationMs") ?: envelope?.get("executionTime")).whole,
        ending = ending,
    )
}

/** Pictures that came back, for example what a browser looked like. */
internal fun Entry.Call.pictures(): List<Attachment> =
    content
        .mapNotNull { it["content"].fields }
        .filter { it["type"].string == "image" }
        .take(MOST_PICTURES)
        .map { it.toPicture() }

private fun JsonObject.toPicture(): Attachment {
    val mimeType = this["mimeType"].string.orEmpty()
    val data = this["data"].string.orEmpty()
    val address = if (data.startsWith("data:")) data else "data:$mimeType;base64,$data"
    return Attachment(
        name = "",
        mimeType = mimeType,
        kind = Attachment.Kind.Image,
        thumbnail = address.takeIf { data.isNotEmpty() && data.length <= LARGEST_PICTURE },
    )
}

/** The end of a program: Codex says it at the top, Cursor inside of a wrapper. */
private fun JsonElement?.commandResult(): JsonObject? {
    val outer = fields ?: return null
    val inner = outer["value"].fields ?: outer["success"].fields ?: outer["result"].fields?.get("value").fields
    return listOfNotNull(outer, inner).firstOrNull { "exitCode" in it }
}

private fun textOf(blocks: List<JsonElement>): String =
    blocks
        .mapNotNull { block ->
            val fields = block.fields ?: return@mapNotNull block.string
            val inner = if (fields["type"].string == "content") fields["content"].fields else fields
            inner?.words("text") ?: inner?.words("output") ?: inner?.get("resource").fields?.words("text")
        }.joinToString("\n")

/** The words in an answer that has some, however deep they lie. */
private fun JsonElement?.readableText(depth: Int = 0): String? {
    string?.let { return it }
    elements?.let { return textOf(it).ifBlank { null } }
    val fields = fields?.takeIf { depth < MOST_WRAPPERS } ?: return null
    return fields.foundInFiles()
        ?: fields["file"].fields?.words("content")
        ?: fields.words("content", "output", "stdout", "error", "message", "text", "results")
        ?: listOf("content", "contentItems", "value", "success", "result", "error")
            .firstNotNullOfOrNull { fields[it].readableText(depth + 1)?.takeIf(String::isNotBlank) }
        ?: fields["results"].elements?.let(::pagesFound)
        ?: fields["files"].elements?.mapNotNull { it.string }?.joinToString("\n")
}

/** What a search in the web found, one page after the other. */
private fun pagesFound(results: List<JsonElement>): String? =
    results
        .take(MOST_RESULTS)
        .mapNotNull { result ->
            val fields = result.fields ?: return@mapNotNull result.string
            listOfNotNull(fields.words("title"), fields.words("url"), fields.words("snippet", "text"))
                .joinToString("\n")
                .ifEmpty { null }
        }.joinToString("\n\n")
        .ifEmpty { null }

/** Cursor's search answers with a list for each folder it looked into. */
private fun JsonObject.foundInFiles(): String? {
    val folders = this["workspaceResults"].fields ?: return null
    return folders.values
        .mapNotNull { it.fields?.get("output").fields }
        .flatMap { found ->
            found["matches"].elements.orEmpty().mapNotNull { it.fields?.let(::matchLine) } +
                found["files"].elements.orEmpty().mapNotNull { it.string } +
                found["counts"].elements.orEmpty().mapNotNull { count ->
                    count.fields?.let { "${it["file"].string}: ${it["count"].whole}" }
                }
        }.take(MOST_RESULTS)
        .joinToString("\n")
}

private fun matchLine(match: JsonObject): String? {
    val file = match["file"].string ?: return null
    val number = match["lineNumber"].whole?.let { ":$it" }.orEmpty()
    val line = match["line"].string?.let { ": $it" }.orEmpty()
    return file + number + line
}

/** JSON as a person can read it. Null if nothing of it is for people. */
internal fun readableJson(value: JsonElement?): String? {
    val text = ReadableJson().apply { write(value ?: JsonNull, depth = 0) }.text.toString()
    return text.takeUnless { it in setOf("", "null", "{}", "[]", "\"\"") }
}

/** Writes with two spaces for each step inwards, and stops where nobody reads on. */
private class ReadableJson {
    val text = StringBuilder()

    fun write(
        value: JsonElement,
        depth: Int,
    ) {
        when {
            text.length > LONGEST_JSON || (depth > DEEPEST_JSON && value !is JsonPrimitive) -> {
                text.append("…")
            }

            value is JsonObject -> {
                val fields = value.entries.filter { (key, field) -> isForPeople(key, field) }
                writeAll('{', '}', fields, depth) { (key, field) ->
                    text.append(JsonPrimitive(key)).append(": ")
                    write(field, depth + 1)
                }
            }

            value is JsonArray -> {
                writeAll('[', ']', value, depth) { write(it, depth + 1) }
            }

            value is JsonPrimitive -> {
                val words = value.string
                // A tool can pass on what a program printed. Its colors would stand there as codes.
                val plain = if (words != null && ESCAPE in words) terminalText(words) else words
                val short = plain?.cutTo(LONGEST_JSON)
                text.append(if (short == null) value else JsonPrimitive(short))
            }
        }
    }

    private fun <T> writeAll(
        open: Char,
        close: Char,
        items: List<T>,
        depth: Int,
        writeOne: (T) -> Unit,
    ) {
        text.append(open)
        for ((index, item) in items.withIndex()) {
            text.append(if (index == 0) "\n" else ",\n").append("  ".repeat(depth + 1))
            if (text.length > LONGEST_JSON) {
                text.append("…")
                break
            }
            writeOne(item)
        }
        if (items.isNotEmpty()) text.append('\n').append("  ".repeat(depth))
        text.append(close)
    }

    /** Leaves out what only programs need, and the bytes of pictures. */
    private fun isForPeople(
        key: String,
        value: JsonElement,
    ): Boolean {
        val words = value.string ?: return key != "zerosQuestion" && !key.startsWith("_zeros")
        return !key.startsWith("_zeros") &&
            key !in BYTES &&
            !(key == "data" && words.length > SHORT_DATA && ' ' !in words) &&
            !(words.startsWith("data:") && ";base64," in words.take(SHORT_DATA))
    }
}

private val SPOKEN_CODE = Regex("^Exit code (\\d{1,9})(?:\\r?\\n|$)")
private val BYTES = setOf("blob", "base64", "imageData", "encrypted_content")

private const val MOST_PICTURES = 8
private const val LARGEST_PICTURE = 2_000_000
private const val MOST_WRAPPERS = 4
private const val MOST_RESULTS = 1000
private const val LONGEST_JSON = 50_000
private const val DEEPEST_JSON = 10
private const val SHORT_DATA = 256
