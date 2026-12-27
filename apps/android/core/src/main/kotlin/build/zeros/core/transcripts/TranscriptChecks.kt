package build.zeros.core.transcripts

import build.zeros.core.WireJson
import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptPatterns.ANY
import build.zeros.core.transcripts.TranscriptPatterns.END
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** `gh pr checks` ends with an error while checks still run. That is no failure of the step. */
internal object TranscriptChecks {
    const val RUNNING = "Checks are still running."

    fun areRunning(tool: Tool): Boolean {
        if (tool.kind != "execute" || tool.isUnderWay || tool.hasUnknownEnd) return false
        val words = TranscriptCommand.words(tool.input) ?: return false
        val isAboutChecks =
            GH.containsMatchIn(words.firstOrNull().orEmpty()) && words.drop(1).take(2) == listOf("pr", "checks")
        if (!isAboutChecks) return false
        val outer = tool.output.fields
        val result = resultOf(outer)
        val hasFailed = listOf(outer, result).any { it.valueOf("error") != null || it.textOf("status") in FAILURES }
        return when {
            hasFailed -> false
            result["exitCode"].asNumber == STILL_RUNNING -> true
            tool.status != TranscriptEntry.ToolStatus.Completed || result["exitCode"].asNumber != 0.0 -> false
            else -> asksForBuckets(words) && hasPendingBucket(result)
        }
    }

    /** Cursor wraps what the command answered. */
    private fun resultOf(outer: JsonObject): JsonObject {
        if ("exitCode" in outer) return outer
        val inner =
            outer.valueOf("value") ?: outer.valueOf("success") ?: (outer["result"] as? JsonObject)?.valueOf("value")
        return inner.fields.takeIf { "exitCode" in it } ?: outer
    }

    /** Only the plain list of buckets proves something, not what a filter made of it. */
    private fun asksForBuckets(words: List<String>): Boolean {
        if (words.any { FILTER.containsMatchIn(it) }) return false
        val options = words.drop(CHECKS_WORDS)
        val json = options.indexOf(JSON)
        val fields =
            if (json >= 0) {
                options.getOrNull(json + 1)
            } else {
                options.firstOrNull { it.startsWith("$JSON=") }?.removePrefix("$JSON=")
            }
        return "bucket" in fields.orEmpty().split(",")
    }

    private fun hasPendingBucket(result: JsonObject): Boolean {
        val text = (result.valueOf("output") ?: result.valueOf("stdout")).asText ?: return false
        if (text.length > LONGEST) return false
        val checks: JsonElement =
            try {
                WireJson.parseToJsonElement(text)
            } catch (_: IllegalArgumentException) {
                // It is cut, or the command answered in words.
                return false
            }
        val buckets = (checks as? JsonArray).orEmpty().map { it.fields.textOf("bucket") }
        return "pending" in buckets && buckets.all { it in setOf("pass", "pending", "skipping") }
    }

    private const val STILL_RUNNING = 8.0
    private const val CHECKS_WORDS = 3
    private const val LONGEST = 256_000
    private const val JSON = "--json"
    private val FAILURES = setOf("cancelled", "declined", "interrupted", "error")
    private val GH = Regex("^(?:/$ANY*/)?gh$END")
    private val FILTER = Regex("""^(?:--jq(?:=|\z)|--template(?:=|\z)|-[qt])""")
}
