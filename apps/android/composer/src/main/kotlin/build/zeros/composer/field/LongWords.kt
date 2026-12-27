package build.zeros.composer.field

/**
 * Where a word goes on that is too long. Android keeps the whole word with each of its lines, so one of 100,000 letters,
 * such as code without any space, takes half a gigabyte, and the app would end. It has to be shown in pieces.
 */
internal fun CharSequence.longWordEnds(): List<Int> {
    var letters = 0
    return indices.filter {
        letters = if (this[it].endsWord) 0 else letters + 1
        (letters > LONGEST && !this[it].belongsTo(this[it - 1])).also { isLong -> if (isLong) letters = 1 }
    }
}

/** Where Android ends a word, besides at the end of a line. */
private val Char.endsWord: Boolean
    get() = this == ' ' || this == '\n' || this in '\u2000'..'\u200A' || this in '\u3000'..'\u9FFF'

/** For the eye both are one letter. */
private fun Char.belongsTo(last: Char): Boolean =
    isLowSurrogate() || this == JOINER || last == JOINER || category in marks

private val marks =
    setOf(CharCategory.NON_SPACING_MARK, CharCategory.COMBINING_SPACING_MARK, CharCategory.ENCLOSING_MARK)

private const val LONGEST = 1_000
private const val JOINER = '\u200D'
