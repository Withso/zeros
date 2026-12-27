package build.zeros.core.turns

/** "Which loader?" as in "Asked which loader". */
internal fun String.asIndirect(): String {
    val line = oneLine().trimEnd('?', ' ')
    // "I" and "API" keep their size.
    val isWord = line.length > 1 && line[1].isLowerCase()
    return if (isWord) line.replaceFirstChar(Char::lowercaseChar) else line
}

internal fun String.asTitle(): String = oneLine().removeSuffix("…").trimEnd('.', ':', ' ')

/** On one line, and not longer than a row can use. */
internal fun String.oneLine(): String = take(LONGEST_TITLE * 4).replace(SPACES, " ").trim().cutTo(LONGEST_TITLE)

internal fun String.fileName(): String = trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').oneLine()

/** As the row says it: "9s", "1m 02s", "1h 05m". Null for less than a second. */
internal fun durationWords(milliseconds: Long): String? {
    val seconds = milliseconds / 1000
    return when {
        seconds <= 0 -> null
        seconds < 60 -> "${seconds}s"
        seconds < 3600 -> "${seconds / 60}m ${twoDigits(seconds % 60)}s"
        else -> "${seconds / 3600}h ${twoDigits(seconds / 60 % 60)}m"
    }
}

private fun twoDigits(number: Long): String = number.toString().padStart(2, '0')

private val SPACES = Regex("\\s+")
private const val LONGEST_TITLE = 200
