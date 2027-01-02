package build.zeros.core.turns

/**
 * What a program printed, as it stood in a terminal in the end: no colors, and a line that was written over counts
 * once. The end of a long output matters most, so the front goes first, and a line with dots says so.
 */
internal fun terminalText(printed: String): String {
    val isLong = printed.length > MOST_READ
    val screen = Screen()
    screen.print(if (isLong) printed.substring(printed.length - MOST_READ) else printed)
    val text = screen.text().trimEnd()
    if (!isLong && text.length <= LONGEST_TEXT) return text
    val start = maxOf(0, text.length - LONGEST_TEXT)
    val wholeLine = text.indexOf('\n', start) + 1
    // A single line without an end is cut anywhere.
    return "…\n" + text.substring(if (wholeLine in 1..start + LONGEST_LINE) wholeLine else start.behindPair(text))
}

/** The same for one line of a log. Most have nothing to take away. */
internal fun terminalLine(printed: String): String =
    if (printed.none { (it < ' ' && it != '\t') || it == DELETE }) {
        printed
    } else {
        Screen().apply { print(printed) }.text()
    }

/** Cuts words at the end, never in the middle of a sign that takes two places. */
internal fun String.cutTo(most: Int): String {
    if (length <= most) return this
    val end = if (this[most - 1].isHighSurrogate()) most - 1 else most
    return substring(0, end) + "…"
}

private fun Int.behindPair(text: String): Int =
    if (this < text.length &&
        text[this].isLowSurrogate()
    ) {
        this + 1
    } else {
        this
    }

/** One line of a terminal at a time. Lines above can't be changed any more. */
private class Screen {
    private val done = StringBuilder()
    private val line = StringBuilder()
    private var place = 0

    fun text(): String = done.toString() + line

    fun print(printed: String) {
        var index = 0
        while (index < printed.length) {
            val char = printed[index]
            if (char == ESCAPE) {
                index = control(printed, index + 1)
                continue
            }
            when {
                char == '\n' -> endLine()
                char == '\r' -> place = 0
                char == '\b' -> place = maxOf(0, place - 1)
                char == '\t' || (char >= ' ' && char != DELETE) -> put(char)
            }
            index++
        }
    }

    private fun put(char: Char) {
        if (place < line.length) line.setCharAt(place, char) else line.append(char)
        place++
    }

    private fun endLine() {
        done.append(line).append('\n')
        line.setLength(0)
        place = 0
    }

    /** Reads what follows an escape sign, and gives the place behind it. */
    private fun control(
        printed: String,
        start: Int,
    ): Int {
        val kind = printed.getOrNull(start) ?: return start
        return when (kind) {
            '[' -> {
                var end = start + 1
                while (end < printed.length && printed[end] in ' '..'?') end++
                erase(printed.getOrNull(end), printed.substring(start + 1, end))
                end + 1
            }

            // A title for the window, or a link. It ends with a bell or with another escape sign.
            ']', 'P', '_', '^' -> {
                var end = start + 1
                while (end < printed.length && printed[end] != BELL && printed[end] != ESCAPE) end++
                if (printed.getOrNull(end) == ESCAPE) end + 2 else end + 1
            }

            // The set of letters. The app only knows one.
            '(', ')', '*', '+' -> {
                start + 2
            }

            else -> {
                start + 1
            }
        }
    }

    private fun erase(
        command: Char?,
        value: String,
    ) {
        when (command) {
            'K' -> {
                when (value) {
                    "", "0" -> line.setLength(minOf(line.length, place))
                    "2" -> clearLine()
                }
            }

            'G' -> {
                place = ((value.toIntOrNull() ?: 1) - 1).coerceIn(0, line.length)
            }
        }
    }

    /** The place stays where it is, so spaces stand in front of it. */
    private fun clearLine() {
        line.setLength(0)
        repeat(place) { line.append(' ') }
    }
}

internal const val ESCAPE = '\u001B'
private const val BELL = '\u0007'
private const val DELETE = '\u007F'
private const val LONGEST_TEXT = 200_000

/** Control signs take room too, so a bit more than what is shown is read. */
private const val MOST_READ = 2 * LONGEST_TEXT
private const val LONGEST_LINE = 2000
