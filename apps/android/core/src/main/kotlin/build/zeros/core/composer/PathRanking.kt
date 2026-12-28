package build.zeros.core.composer

/** A file or a folder of the workspace, from the top of the repository and without a slash at the end. */
internal data class PathEntry(
    val path: String,
    val isFolder: Boolean,
)

/** An entry that fits what was typed. A lower [score] fits better, and [letters] of its path are the ones that did. */
internal data class PathMatch(
    val entry: PathEntry,
    val score: Int,
    val letters: List<IntRange>,
)

/** The server names only files, so their folders are read off the paths. */
internal fun List<String>.entries(): List<PathEntry> {
    val files = filterNot { it.isEmpty() || it.endsWith('/') }
    val folders = flatMap { path -> path.indices.filter { path[it] == '/' }.map(path::take) }.filterNot { it.isEmpty() }
    return files.distinct().map { PathEntry(it, false) } + folders.distinct().map { PathEntry(it, true) }
}

/** The best ones first, in the order of the Mac. */
internal fun Iterable<PathEntry>.ranked(query: String): List<PathMatch> {
    val asked = query.asPathQuery()
    // A slash opens one level. The folder itself stays nearest the keyboard.
    if (asked.endsWith('/') && any { it.isFolder && it.path.equals(asked.dropLast(1), true) }) {
        val folder = asked.dropLast(1)
        return filter { it.path.equals(folder, true) || it.path.substringBeforeLast('/', "").equals(folder, true) }
            .mapNotNull { it.match(asked) }
            .sortedWith(
                compareBy<PathMatch> { it.score }
                    .thenByDescending { it.entry.isFolder }
                    .thenBy(String.CASE_INSENSITIVE_ORDER) { it.entry.path },
            )
    }
    // After a space only a name that has this space still counts.
    val spaced = query.lowercase().removePrefix("./").takeIf { query.lastOrNull()?.isWhitespace() == true }
    return filter { spaced == null || it.match(spaced) != null }.mapNotNull { it.match(asked) }.sortedWith(bestFirst)
}

internal fun String.asPathQuery(): String = trim().lowercase().removePrefix("./")

private val bestFirst =
    compareBy<PathMatch> { it.score }
        .thenBy { match -> match.entry.path.count { it == '/' } }
        .thenBy { it.entry.path.length }
        .thenBy(String.CASE_INSENSITIVE_ORDER) { it.entry.path }
        .thenBy { it.entry.path }

private const val INSIDE_NAME = 10
private const val INSIDE_PATH = 60
private const val SCATTERED_IN_NAME = 200
private const val SCATTERED_IN_PATH = 400

/** Null when nothing fits. The numbers are the Mac's: the name first, then the path, then letters that lie apart. */
internal fun PathEntry.match(query: String): PathMatch? {
    val full = path.lowercase()
    val nameStart = full.lastIndexOf('/') + 1
    val name = full.substring(nameStart)

    fun fits(
        score: Int,
        letters: List<IntRange>,
    ) = PathMatch(this, score, letters.takeIf { full.length == path.length }.orEmpty())

    fun run(
        score: Int,
        start: Int,
        length: Int = query.length,
    ) = fits(score, listOf(start until start + length))

    val word = name.wordStart(query)
    return when {
        query.isEmpty() -> {
            fits(if (isFolder) 1 else 0, emptyList())
        }

        isFolder && query == "$full/" -> {
            run(0, 0, full.length)
        }

        isFolder && query == "$name/" -> {
            run(0, nameStart, name.length)
        }

        name == query -> {
            run(0, nameStart)
        }

        word == 0 -> {
            run(1, nameStart)
        }

        word > 0 -> {
            run(2, nameStart + word)
        }

        query in name -> {
            name.indexOf(query).let { run(INSIDE_NAME + it, nameStart + it) }
        }

        query in full -> {
            full.indexOf(query).let { run(INSIDE_PATH + it, it) }
        }

        else -> {
            name.scattered(query, nameStart)?.let { fits(SCATTERED_IN_NAME, it) }
                ?: full.scattered(query, 0)?.let { fits(SCATTERED_IN_PATH, it) }
        }
    }
}

/** Where a word of this name begins with [query], or -1. */
private fun String.wordStart(query: String): Int =
    indices.firstOrNull { (it == 0 || this[it - 1] in " -_/.") && startsWith(query, it) } ?: -1

/** Every letter of [query] in its order, with others between them. */
private fun String.scattered(
    query: String,
    offset: Int,
): List<IntRange>? {
    var from = 0
    val found =
        query.map { letter ->
            val at = indexOf(letter, from)
            if (at < 0) return null
            from = at + 1
            offset + at
        }
    return found.runs()
}

private fun List<Int>.runs(): List<IntRange> =
    fold(emptyList()) { runs, at ->
        val last = runs.lastOrNull()
        if (last != null && last.last + 1 == at) runs.dropLast(1) + listOf(last.first..at) else runs + listOf(at..at)
    }
