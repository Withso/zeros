package build.zeros.core.composer

/** What opens a list while a person writes. */
public enum class Sign(
    public val letter: Char,
) {
    /** Files and folders. */
    At('@'),

    /** Commands and skills. */
    Slash('/'),

    /** Pull requests. */
    Hash('#'),
}

/** A sign and what was written behind it, up to the cursor. A picked row takes the place of [start] to [end]. */
public data class Typed(
    val sign: Sign,
    val query: String,
    val start: Int,
) {
    public val end: Int
        get() = start + 1 + query.length
}

/** The sign that belongs to the cursor, by the rules of the Mac. A pill ends a word like a new line does. */
public fun Words.typedAt(cursor: Int): Typed? {
    val from = text.take(cursor).indexOfLast { it == '\n' || it in Words.Marks } + 1
    val line = text.substring(from, cursor)
    val typed = Sign.entries.mapNotNull { it.typedIn(line) }.maxByOrNull { it.start } ?: return null
    return typed.copy(start = from + typed.start)
}

/** Only the sign the cursor is still in counts, so an earlier one never comes back by itself. */
private fun Sign.typedIn(line: String): Typed? {
    val start = line.indices.lastOrNull { line[it] == letter && startsWord(line, it) } ?: return null
    val query = line.substring(start + 1)
    return Typed(this, query, start).takeIf { reads(query) }
}

/** An address or a path in a sentence opens nothing. */
private fun Sign.startsWord(
    line: String,
    at: Int,
): Boolean {
    val before = line.getOrNull(at - 1) ?: return true
    return when (this) {
        Sign.At -> before in " \t([{\"'\u201C\u2018"
        Sign.Slash -> before in " \t"
        Sign.Hash -> before == ' '
    }
}

/** A name of a file can have spaces, a command and a number can't. */
private fun Sign.reads(query: String): Boolean =
    when (this) {
        Sign.At -> query.firstOrNull()?.isWhitespace() != true
        Sign.Slash -> query.none { it.isWhitespace() || it == '/' }
        Sign.Hash -> query.none { it.isWhitespace() || it == '#' }
    }

/**
 * Whether the list of what is typed may stand there. It closes after a space that nothing matches, so an @ in a normal
 * sentence does no harm, and comes back as soon as a person deletes to before that.
 */
internal class ListDoor {
    private var shut: Typed? = null

    /** Closed by the person: the same word doesn't open it again. */
    private var byHand = false

    fun admits(typed: Typed?): Boolean {
        val shut = shut ?: return typed != null
        val same = typed != null && typed.sign == shut.sign && typed.start == shut.start
        if (same && (byHand || !comesBack(typed, shut))) return false
        this.shut = null
        return typed != null
    }

    fun close(
        typed: Typed,
        byHand: Boolean,
    ) {
        shut = typed
        this.byHand = byHand
    }

    private fun comesBack(
        typed: Typed,
        shut: Typed,
    ) = typed.query.length < shut.query.length && shut.query.startsWith(typed.query)
}
