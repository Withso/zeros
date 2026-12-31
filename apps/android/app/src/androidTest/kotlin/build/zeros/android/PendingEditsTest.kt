package build.zeros.android

import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import org.junit.Assert.assertEquals
import org.junit.Test

class PendingEditsTest {
    private val previous = Draft(Words("Original"))
    private val tile = Tile("tile", TileContent.PastedText("Notes"))
    private val newer = Draft(Words("New draft"))

    @Test
    fun aLateFileDoesNotReplaceNewerWordsOrRepeatOldOnes() {
        val late = previous.copy(tiles = listOf(tile))
        assertEquals(newer.copy(tiles = listOf(tile)), newer.afterTransfer(previous, late))
        assertEquals(late, previous.afterTransfer(previous, late))
    }

    @Test
    fun aLateEditKeepsBothChangesAndNeverSendsTheNewerDraft() {
        val late = previous.copy(words = Words("Original and tests"))
        val kept = newer.afterTransfer(previous, late)
        assertEquals("New draft\nand tests", kept.words.text)
        assertEquals(newer, newer.afterTransfer(previous, previous))
    }
}
