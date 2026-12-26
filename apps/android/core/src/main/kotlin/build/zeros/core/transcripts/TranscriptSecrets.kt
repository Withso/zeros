package build.zeros.core.transcripts

import build.zeros.core.WireJson
import build.zeros.core.transcripts.TranscriptPatterns.ANY
import build.zeros.core.transcripts.TranscriptPatterns.SPACE
import build.zeros.core.transcripts.TranscriptPatterns.SPACES
import build.zeros.core.transcripts.TranscriptPatterns.WORD_EDGE
import build.zeros.core.transcripts.TranscriptPatterns.anyCase
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Takes out of what an agent reported whatever nobody should pass on. The Mac does it to the same texts and no others. */
internal object TranscriptSecrets {
    fun removedFrom(text: String): String {
        val withoutZerosKeys = ZEROS_KEYS.fold(text) { rest, key -> rest.replace(key, "[redacted]") }
        // Word by word, because looking for an address inside one endless word takes very long.
        val withoutAddresses =
            withoutZerosKeys.replace(MAYBE_ADDRESS) { word ->
                if ('@' in word.value) word.value.replace(ADDRESS, "[email]") else word.value
            }
        return OTHERS.fold(withoutAddresses) { rest, (secret, instead) -> rest.replace(secret, instead) }
    }

    /** What the report says to a person, without its wrapping. */
    fun readable(report: String): String {
        val plain =
            report
                .replace(TERMINAL_CODE, "")
                .split(NEW_LINE)
                .filterNot { CODE_PLACE.containsMatchIn(it) }
                .joinToString("\n")
                .trimmed()
        return messageInside(plain) ?: removedFrom(plain)
    }

    /** Many agents wrap their errors in JSON. */
    private fun messageInside(plain: String): String? {
        val start = plain.indexOf('{')
        val end = plain.lastIndexOf('}')
        if (start < 0 || end <= start) return null
        val wrapping = json(plain.substring(start, end + 1)) ?: return null
        val error = wrapping["error"]
        val inError = if (error.asText != null) error else error.fields.valueOf("message")
        val message = (inError ?: wrapping["message"]).asText
        return when {
            message != null && message.saysSomething -> readable(message)
            "error" in wrapping || API_ERROR.containsMatchIn(plain) -> "The provider reported an error."
            else -> null
        }
    }

    /** Null for prose that has braces in it. */
    private fun json(text: String): JsonObject? =
        try {
            WireJson.parseToJsonElement(text).takeIf { it.isStrict } as? JsonObject
        } catch (_: IllegalArgumentException) {
            null
        }

    /** The parser lets words without quotes through. */
    private val JsonElement.isStrict: Boolean
        get() =
            when (this) {
                is JsonObject -> values.all { it.isStrict }
                is JsonArray -> all { it.isStrict }
                JsonNull -> true
                is JsonPrimitive -> isString || JSON_WORD.matches(content)
            }

    private val JSON_WORD = Regex("""true|false|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?""")
    private val NEW_LINE = Regex("\r?\n")
    private val TERMINAL_CODE = Regex("\u001B(?:\\[[0-?]*[ -/]*[@-~]|][^\u001B\u0007]*(?:\u0007|\u001B\\\\))")

    /** A line such as `at read (/app/provider.ts:3:4)`. */
    private val CODE_PLACE = Regex("""^$SPACE+at$SPACE+(?:$ANY+[(]|(?:[A-Za-z0-9_.+-]+:|[/\\]))""")
    private val API_ERROR = anyCase("^API Error$WORD_EDGE")
    private val MAYBE_ADDRESS = Regex("[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+)?")
    private val ADDRESS = Regex("""^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$WORD_EDGE""")

    private const val END_OF_KEY = "(?![A-Za-z0-9_-])"
    private const val FIELDS =
        "password|passwd|secret|token|access_token|refresh_token|refresh_binding|refreshBinding|api_key|apikey|" +
            "client_secret"

    private val ZEROS_KEYS =
        listOf(
            "z0d_[A-Za-z0-9_-]{43}",
            "(?:zws|zwh|zwb|zwp|zsh|zgw|zgp|zgn|zwa)_[A-Za-z0-9_-]{43}",
            """zeros-cloud-token\.[A-Za-z0-9_-]{63}""",
        ).map { Regex("$WORD_EDGE$it$END_OF_KEY") }

    /** In the Mac's order, because one rule can leave something for the next. */
    private val OTHERS =
        listOf(
            anyCase(
                """(\\?"(?:$FIELDS|id_token|authorization|private_key|session_key)\\?"$SPACE*:$SPACE*\\?")[^"\\]*(\\?")""",
            ) to "$1[redacted]$2",
            anyCase("""$WORD_EDGE($FIELDS)(=|:$SPACE*)[^$SPACES&"'\\,;]+""") to "$1$2[redacted]",
            Regex("$WORD_EDGE(Bearer|Basic)$SPACE+[A-Za-z0-9._~+/=-]{8,}") to "$1 [redacted]",
            Regex(
                """${WORD_EDGE}eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}$WORD_EDGE""",
            ) to "[jwt]",
            Regex(
                """$WORD_EDGE(?:ghs_[0-9]+_[A-Za-z0-9._-]{40,}|ghs_[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{8,})+|""" +
                    "(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,})$WORD_EDGE",
            ) to "[api-key]",
            Regex("""${WORD_EDGE}zghrb_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$WORD_EDGE""") to "[redacted]",
            Regex(
                "$WORD_EDGE(?:sk-[A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|" +
                    "(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})$WORD_EDGE",
            ) to "[api-key]",
        )
}
