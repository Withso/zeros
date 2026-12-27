package build.zeros.composer

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.placeCursorAtEnd
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Words

/** The words in the field while a person writes. A pill is one character, see [Words]. */
@Stable
public class WrittenWords(
    words: Words = Words(),
) {
    internal val field = TextFieldState(words.text)

    internal var pills: Map<Char, Pill> by mutableStateOf(words.pills)

    public val words: Words
        get() = Words("${this.field.text}", pills)

    /** With the cursor, or with what is selected. */
    public val edited: EditedWords
        get() = EditedWords(words, this.field.selection.min, this.field.selection.max)

    /** Only what differs is replaced, so undo has small steps. */
    public fun show(edited: EditedWords) {
        pills = edited.words.pills
        field.edit {
            replaceChanged(edited.words.text)
            selection = TextRange(edited.start, edited.end)
        }
    }

    /** Those of another message, with the cursor behind them. Undo doesn't lead back to the one before. */
    @OptIn(ExperimentalFoundationApi::class)
    public fun show(words: Words) {
        pills = words.pills
        field.edit {
            replaceChanged(words.text)
            placeCursorAtEnd()
        }
        // It would bring back the letters without their pills.
        field.undoState.clearHistory()
    }

    internal fun selectPill(index: Int) {
        field.edit { selection = TextRange(index, index + 1) }
    }

    internal fun remove(index: Int) {
        field.edit { replace(index, index + 1, "") }
    }
}

private fun TextFieldBuffer.replaceChanged(text: String) {
    val old = asCharSequence()
    val start = old.commonPrefixWith(text).length
    val end = minOf(old.commonSuffixWith(text).length, minOf(old.length, text.length) - start)
    if (start + end < maxOf(old.length, text.length)) {
        replace(start, old.length - end, text.substring(start, text.length - end))
    }
}
