package build.zeros.core.transcripts

/**
 * The Mac looks through texts with JavaScript's patterns. Java and Android each have their own idea of `\s`, `\b`, `\d`,
 * `.` and `$`, so the patterns for copied text spell out what JavaScript means by them.
 */
internal object TranscriptPatterns {
    /** For the inside of a class of characters. */
    const val SPACES = """\t\n\x0B\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"""
    const val SPACE = "[$SPACES]"
    const val WORD = "[A-Za-z0-9_]"
    const val WORD_EDGE = "(?:(?<=$WORD)(?!$WORD)|(?<!$WORD)(?=$WORD))"
    const val LINE_BREAK = """[\n\r\u2028\u2029]"""
    const val ANY = """[^\n\r\u2028\u2029]"""
    const val END = """\z"""

    fun anyCase(pattern: String): Regex = Regex(pattern, RegexOption.IGNORE_CASE)
}

/** What JavaScript takes for white space, which isn't quite what Kotlin does. */
internal val Char.isTranscriptSpace: Boolean
    get() =
        when (this) {
            ' ', in '\t'..'\r', '\u00A0', '\u1680', in '\u2000'..'\u200A' -> true
            '\u2028', '\u2029', '\u202F', '\u205F', '\u3000', '\uFEFF' -> true
            else -> false
        }

internal fun String.trimmed(): String = trim { it.isTranscriptSpace }

internal fun String.trimmedEnd(): String = trimEnd { it.isTranscriptSpace }

internal val String.saysSomething: Boolean get() = !all { it.isTranscriptSpace }
