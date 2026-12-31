package build.zeros.composer

import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import build.zeros.core.composer.add
import build.zeros.core.composer.move
import build.zeros.core.composer.putBack
import build.zeros.core.composer.remove
import kotlin.test.Test
import kotlin.test.assertEquals

class LocalTilesTest {
    @Test
    fun aFailedSendCanReturnEveryTileAndKeepTheLaterCopy() {
        val tile = Tile("first", TileContent.PastedText("Notes"))
        val original = List(AttachmentPolicy.MAX_COUNT - 1) { tile.copy(id = it.toString()) }
        var field = Draft(Words("Later"))
        val target = LocalTiles({ field }) { field = it }
        target.reserved = original
        val added = listOf(tile, tile.copy(id = "second"))
        val leftOut = target.now.add(added).leftOut
        target.change { it.add(added).draft }
        assertEquals(AttachmentPolicy.MAX_COUNT, original.size + field.tiles.size)
        assertEquals(1, leftOut)
        val copy = tile.copy(content = TileContent.PastedText("Copied"))
        target.replace(tile.id, listOf(copy))
        assertEquals(Draft(Words("Later"), listOf(copy)), field)
        target.reserved = emptyList()
        target.change { it.add(added.last()).draft }
        assertEquals(listOf(copy, added.last()), field.tiles)
    }

    @Test
    fun movingAndUndoUseOnlyVisiblePositionsWhileSending() {
        val held = Tile("sent", TileContent.PastedText("Notes"))
        val first = held.copy(id = "first")
        val second = held.copy(id = "second")
        val third = held.copy(id = "third")
        var field = Draft()
        val target = LocalTiles({ field }) { field = it }
        target.reserved = listOf(held)
        target.change { it.add(first, second, third).draft }
        assertEquals(listOf(first, second, third), field.tiles)
        target.change { it.move(third.id, 1) }
        assertEquals(listOf(first, third, second), field.tiles)
        val removed = checkNotNull(target.find(third.id))
        assertEquals(1, removed.index)
        target.change { it.remove(third.id) }
        target.reserved = emptyList()
        target.change { it.putBack(removed) }
        assertEquals(listOf(first, third, second), field.tiles)
    }
}
