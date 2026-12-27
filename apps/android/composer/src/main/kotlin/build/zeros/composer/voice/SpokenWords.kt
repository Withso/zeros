package build.zeros.composer.voice

/** What was said so far. The phone is sure of [sure], and may still change [guess], which follows it. */
internal data class SpokenWords(
    private val settled: String = "",
    private val latest: List<String> = emptyList(),
    /** How many of the latest words were the same the last time. */
    private val steady: Int = 0,
) {
    val sure: String get() = join(settled, latest.take(steady).joinToString(" "))
    val guess: String get() = latest.drop(steady).joinToString(" ")
    val all: String get() = join(sure, guess)

    fun hear(words: Heard.Words): SpokenWords {
        val next = words.text.split(' ').filter { it.isNotEmpty() }
        if (words.isSure) return SpokenWords(join(settled, next.joinToString(" ")))
        return copy(latest = next, steady = next.zip(latest).takeWhile { (new, old) -> new == old }.size)
    }
}

/** [said] with the spaces it needs between the words around the cursor. */
public fun spokenBetween(
    before: CharSequence,
    said: String,
    after: CharSequence,
): String {
    val words = said.trim()
    if (words.isEmpty()) return ""
    val first = before.lastOrNull()
    val opens = first == null || first.isWhitespace() || first in "([{“‘\"'"
    val closes = after.firstOrNull()?.let { it.isWhitespace() || it in ".,;:!?)]}”’\"'" } ?: true
    return (if (opens) "" else " ") + words + (if (closes) "" else " ")
}

internal fun join(
    first: String,
    second: String,
): String = listOf(first, second).filter { it.isNotEmpty() }.joinToString(" ")
