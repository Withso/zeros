package build.zeros.core.transcripts

/** How much of each part a transcript keeps. What is cut always says so, so a part never passes for the whole. */
internal object TranscriptClipping {
    /** For what people and agents wrote, which is what a transcript is for. */
    fun prose(text: String): String {
        if (text.length <= LONGEST_PROSE) return text
        val start = start(text, LONGEST_PROSE)
        return "$start\n… (${text.length - start.length} more characters)"
    }

    /** For what a step got or answered. It only has to show what happened. */
    fun step(text: String): String {
        val lines = text.split("\n")
        if (lines.size <= MOST_LINES && text.length <= LONGEST_STEP) return text
        if (lines.first().length + 1 > LONGEST_STEP) {
            // One line that is too long. A part of it tells more than nothing.
            val start = start(lines.first(), LONGEST_STEP)
            return "$start\n… (${text.length - start.length} more characters)"
        }
        var length = 0
        val kept =
            lines.take(MOST_LINES).takeWhile {
                length += it.length + 1
                length <= LONGEST_STEP
            }
        return kept.joinToString("\n") + "\n… (${lines.size - kept.size} more lines)"
    }

    /** At most [length] of it, without cutting a character in half. */
    fun start(
        text: String,
        length: Int,
    ): String =
        when {
            text.length <= length -> text
            text[length - 1].isHighSurrogate() -> text.substring(0, length - 1)
            else -> text.substring(0, length)
        }

    /** As a block of code, which text with such blocks in it can't end early. Empty if there is nothing to show. */
    fun block(
        text: String,
        language: String = "",
        clipped: (String) -> String = ::step,
    ): String {
        val body = clipped(text).trimmedEnd()
        if (body.isEmpty()) return ""
        val fence = "`".repeat(maxOf(SHORTEST_FENCE, longestRun(body) + 1))
        return "$fence$language\n$body\n$fence"
    }

    private fun longestRun(text: String): Int {
        var longest = 0
        var run = 0
        for (char in text) {
            run = if (char == '`') run + 1 else 0
            longest = maxOf(longest, run)
        }
        return longest
    }

    private const val LONGEST_PROSE = 20_000
    private const val LONGEST_STEP = 2_000
    private const val MOST_LINES = 40
    private const val SHORTEST_FENCE = 3
}
