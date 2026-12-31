package build.zeros.core.pulls

public data class CheckLogLine(
    val text: String,
    val tone: Tone = Tone.Plain,
) {
    public enum class Tone { Plain, Warning, Error }
}

/** What came of the question for a check's log. */
public sealed interface CheckLog {
    /** The last lines, where a failure is. */
    public data class Lines(
        val lines: List<CheckLogLine>,
        val truncated: Boolean = false,
    ) : CheckLog

    public data object TooLong : CheckLog

    public data object Missed : CheckLog
}

/** A log of GitHub Actions without its times and colors, and with its marks as words. */
internal fun checkLogLines(raw: String): List<CheckLogLine> =
    raw
        .removePrefix("\uFEFF")
        .split('\n')
        .mapNotNull(::checkLogLine)
        .dropLastWhile { it.text.isBlank() }
        .takeLast(MOST_LINES)
        .map { if (it.text.length <= LONGEST_LINE) it else it.copy(text = it.text.shortened()) }

private fun String.shortened(): String = take(LONGEST_LINE).dropLastWhile(Char::isHighSurrogate) + "…"

private fun checkLogLine(raw: String): CheckLogLine? {
    val text = raw.removeSuffix("\r").replaceFirst(TIME, "").replace(COLORS, "")
    val mark = MARK.find(text)
    if (mark == null) {
        return if (ERROR.containsMatchIn(text)) CheckLogLine(text, CheckLogLine.Tone.Error) else CheckLogLine(text)
    }
    val rest = text.removeRange(mark.range)
    return when (mark.value.trim('#', '[', ']')) {
        "endgroup" -> null
        "error" -> CheckLogLine("Error: $rest", CheckLogLine.Tone.Error)
        "warning" -> CheckLogLine("Warning: $rest", CheckLogLine.Tone.Warning)
        "notice" -> CheckLogLine("Notice: $rest")
        "debug" -> CheckLogLine("Debug: $rest")
        "command" -> CheckLogLine("$ $rest")
        else -> CheckLogLine(rest)
    }
}

internal const val MOST_LINES = 300

/** An error can quote a whole file that has no line breaks. */
internal const val LONGEST_LINE = 2_000
private val COLORS = Regex("\u001B\\[[0-9;?]*[ -/]*[@-~]")
private val TIME = Regex("""^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?""")
private val ERROR =
    Regex(
        """(?:^\s*|: )(?:(?:fatal )?error:|FAIL(?:ED)?\b|Process completed with exit code [1-9])""",
        RegexOption.IGNORE_CASE,
    )
private val MARK = Regex("""^(?:##\[(?:group|endgroup|error|warning|notice|debug|command|section)]|\[command])""")
