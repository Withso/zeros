package build.zeros.android

import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.AttachmentPolicy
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
    fun aRejectedFollowUpRecoversItsChoiceAndBothSetsOfTiles() {
        val choice = AgentChoice("claude", "claude-opus-5-5[1m]", permissionMode = AgentChoice.FULL)
        val first = List(AttachmentPolicy.MAX_COUNT - 1) { tile.copy(id = it.toString()) }
        val sent = previous.copy(tiles = first, choice = choice)
        val later = newer.copy(tiles = listOf(tile), choice = choice)
        val restored = sent.withLaterEdits(later)
        assertEquals(choice, restored.choice)
        assertEquals("Original\nNew draft", restored.words.text)
        assertEquals(first + tile, restored.tiles)
    }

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
