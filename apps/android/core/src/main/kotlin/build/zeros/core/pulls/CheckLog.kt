package build.zeros.core.pulls

import build.zeros.core.turns.terminalLine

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
internal fun checkLog(
    raw: String,
    truncated: Boolean,
): CheckLog.Lines {
    val tail = ArrayDeque<CheckLogLine>()
    var partial = truncated
    for (rawLine in raw.removePrefix("\uFEFF").trimEnd('\r', '\n').splitToSequence('\n')) {
        val line = checkLogLine(rawLine) ?: continue
        if (tail.size == MOST_LINES) {
            tail.removeFirst()
            partial = true
        }
        if (line.text.length > LONGEST_LINE) {
            tail.addLast(line.copy(text = line.text.shortened()))
            partial = true
        } else {
            tail.addLast(line)
        }
    }
    while (tail.lastOrNull()?.text?.isBlank() == true) tail.removeLast()
    return CheckLog.Lines(tail, partial)
}

private fun String.shortened(): String = take(LONGEST_LINE).dropLastWhile(Char::isHighSurrogate) + "…"

private fun checkLogLine(raw: String): CheckLogLine? {
    val text = terminalLine(raw.replaceFirst(TIME, ""))
    val mark = MARK.find(text)
    if (mark == null) {
        return if (ERROR.containsMatchIn(text)) CheckLogLine(text, CheckLogLine.Tone.Error) else CheckLogLine(text)
    }
    val rest = text.removeRange(mark.range)
    return when (mark.groupValues[1].ifEmpty { "command" }) {
        "endgroup", "add-matcher", "remove-matcher", "start-action", "end-action" -> null
        "error" -> CheckLogLine("Error: $rest", CheckLogLine.Tone.Error)
        "warning" -> CheckLogLine("Warning: $rest", CheckLogLine.Tone.Warning)
        "notice" -> CheckLogLine("Notice: $rest")
        "debug" -> CheckLogLine("Debug: $rest")
        "command" -> CheckLogLine("$ $rest")
        else -> CheckLogLine(rest)
    }
}

private const val MOST_LINES = 4_096

/** An error can quote a whole file that has no line breaks. */
private const val LONGEST_LINE = 2_000
private val TIME = Regex("""^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?""")
private val ERROR =
    Regex(
        """(?:^\s*|: )(?:(?:fatal )?error:|FAIL(?:ED)?\b|Process completed with exit code [1-9])""",
        RegexOption.IGNORE_CASE,
    )

/** What GitHub's own page reads too, and doesn't show as it stands there. */
private val MARK =
    Regex(
        """^(?:##\[(group|endgroup|error|warning|notice|debug|command|section|""" +
            """add-matcher|remove-matcher|start-action|end-action)(?: [^]]*)?]|\[command])""",
    )
