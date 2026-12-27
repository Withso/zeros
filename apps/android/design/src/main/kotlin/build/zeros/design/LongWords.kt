package build.zeros.design

import androidx.compose.foundation.text.input.OutputTransformation
import androidx.compose.foundation.text.input.insert

/**
 * The same words, to be shown by a text that breaks its lines. Android keeps the whole word with each line of it, so a
 * word of 300,000 letters, such as a file in one line, takes gigabytes, and the system ends the app. Here a word ends
 * after [LONGEST] letters with a hair space, which nobody sees. What is copied or sent must never be this text.
 */
public fun String.withShortWords(): String {
    val ends = longWordEnds()
    if (ends.isEmpty()) return this
    return buildString(length + ends.size) {
        var done = 0
        for (end in ends) {
            append(this@withShortWords, done, end).append(HAIR_SPACE)
            done = end
        }
        append(this@withShortWords, done, this@withShortWords.length)
    }
}

/**
 * What a person selected in a text that is shown [withShortWords], without its hair spaces. One that was written there is
 * lost too, which is rare and changes no word.
 */
public fun String.withoutHairSpaces(): String = replace(HAIR_SPACE, "")

/** [withShortWords] for a field. The field itself keeps what was written. */
public val ShortWords: OutputTransformation =
    OutputTransformation {
        for (end in asCharSequence().longWordEnds().asReversed()) insert(end, HAIR_SPACE)
    }

/** Where a word goes on that is too long. */
private fun CharSequence.longWordEnds(): List<Int> {
    if (length <= LONGEST) return emptyList()
    val ends = mutableListOf<Int>()
    var start = 0
    for (index in indices) {
        if (this[index].endsWord) {
            start = index + 1
        } else if (index - start >= LONGEST && !this[index].belongsTo(this[index - 1])) {
            ends += index
            start = index
        }
    }
    return ends
}

/** Where Android ends a word, besides at the end of a line. */
private val Char.endsWord: Boolean
    get() = this == ' ' || this == '\n' || this in '\u2000'..'\u200A' || this in '\u3000'..'\u9FFF'

/** For the eye both are one letter. */
private fun Char.belongsTo(last: Char): Boolean =
    isLowSurrogate() || this == JOINER || last == JOINER || category in marks

private val marks =
    setOf(CharCategory.NON_SPACING_MARK, CharCategory.COMBINING_SPACING_MARK, CharCategory.ENCLOSING_MARK)

private const val LONGEST = 1000
private const val HAIR_SPACE = "\u200A"
private const val JOINER = '\u200D'
