package build.zeros.composer

import androidx.compose.foundation.ExperimentalFoundationApi
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Words
import kotlin.test.Test
import kotlin.test.assertEquals

@OptIn(ExperimentalFoundationApi::class)
class WrittenWordsTest {
    private val written = WrittenWords()
    private val pill = Words("look at \uE000", mapOf('\uE000' to Pill.File("Row.swift")))

    private fun undo() {
        if (written.field.undoState.canUndo) written.field.undoState.undo()
    }

    @Test
    fun `undo goes one step back in the same message`() {
        written.show(EditedWords(Words("look at "), 8))
        written.show(EditedWords(pill, 9))
        undo()
        assertEquals("look at ", written.words.text)
    }

    @Test
    fun `undo doesn't lead back to the message before`() {
        written.show(EditedWords(pill, 9))
        written.show(Words())
        undo()
        assertEquals(Words(), written.words)
    }
}
