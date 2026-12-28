package build.zeros.core.changes

/** What can be shown of a file, or of what changed in it. */
public sealed interface FileContent {
    /** [columns] is the length of the longest line, in letters of the same width. */
    public data class Lines(
        val rows: List<FileRow>,
        val columns: Int,
        /** There is more, and it is too much to show. */
        val isCut: Boolean = false,
    ) : FileContent

    /** Not a text. */
    public data object Binary : FileContent

    public data class TooLarge(
        val bytes: Long?,
    ) : FileContent

    /** It moved, or only its rights changed. */
    public data class SameText(
        val oldPath: String?,
    ) : FileContent

    /** It isn't there any more. */
    public data object Gone : FileContent

    /** It is there, and the workspace doesn't give it out. */
    public data object Refused : FileContent
}

public sealed interface FileRow {
    public data class Line(
        val kind: LineKind,
        /** Where it stands in the file, for a removed line in the file as it was before. */
        val number: Int,
        val text: String,
    ) : FileRow

    /** Lines between two changes that are the same as before. */
    public data class Gap(
        val lines: Int,
    ) : FileRow

    /** The line above it is the last one and has no end, which can be all that changed. */
    public data object NoLineEnd : FileRow
}

public enum class LineKind { Same, Added, Removed }

/** Limit workspace reads. A patch already recorded in a step has its own bounds. */
internal class FileRows(
    private val maxRows: Int = MAX_ROWS,
    private val maxColumns: Int = MAX_COLUMNS,
) {
    private val rows = mutableListOf<FileRow>()
    private var columns = 0
    var isFull = false
        private set

    val isEmpty: Boolean get() = rows.isEmpty()

    fun line(
        kind: LineKind,
        number: Int,
        source: String,
        start: Int,
        end: Int,
    ) {
        val text = shown(source, start, end)
        columns = maxOf(columns, text.columns)
        add(FileRow.Line(kind, number, text))
    }

    fun add(row: FileRow) {
        if (rows.size < maxRows) rows += row else isFull = true
    }

    fun content(isCut: Boolean = false): FileContent.Lines = FileContent.Lines(rows, columns, isFull || isCut)

    /** One line as it is drawn: with spaces for tabs and for what would break it, and cut if it is endless. */
    private fun shown(
        source: String,
        start: Int,
        end: Int,
    ): String {
        // The end of a line in files from Windows.
        val last = if (end > start && source[end - 1] == '\r') end - 1 else end
        val isLong = last - start > maxColumns
        val stop = if (isLong) start + maxColumns else last
        return buildString(stop - start) {
            for (index in start until stop) {
                when (val letter = source[index]) {
                    '\t' -> repeat(TAB - length % TAB) { append(' ') }
                    '\u2028', '\u2029' -> append(' ')
                    else -> append(if (letter.isISOControl()) ' ' else letter)
                }
            }
            if (isLong) {
                if (last().isHighSurrogate()) deleteCharAt(lastIndex)
                append('…')
            }
        }
    }

    /** A letter that the typeface of code doesn't have can take the place of two. */
    private val String.columns: Int get() = length + count { it >= FIRST_WIDE && it !in NARROW_SIGNS }

    companion object {
        const val MAX_ROWS = 20_000
        const val MAX_COLUMNS = 10_000
        const val TAB = 4
        const val FIRST_WIDE = '\u0370'
        val NARROW_SIGNS = '\u2000'..'\u259F'
    }
}

/** Every line of [text], for a file that is new. */
internal fun wholeFile(text: String): FileContent.Lines {
    val rows = FileRows()
    var start = 0
    var number = 1
    while (start < text.length && !rows.isFull) {
        val end = text.indexOf('\n', start).let { if (it < 0) text.length else it }
        rows.line(LineKind.Added, number++, text, start, end)
        start = end + 1
    }
    return rows.content()
}
