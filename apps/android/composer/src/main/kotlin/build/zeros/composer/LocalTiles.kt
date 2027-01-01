package build.zeros.composer

import build.zeros.core.composer.Draft
import build.zeros.core.composer.Tile

/** The intake counts an unconfirmed send against the limit without showing its tiles in the new field. */
internal class LocalTiles(
    private val read: () -> Draft,
    private val update: (Draft) -> Unit,
) : TileDraft {
    var reserved: List<Tile> = emptyList()

    override val now: Draft
        get() {
            val field = read()
            return if (reserved.isEmpty()) field else field.copy(tiles = field.tiles + reserved)
        }

    override fun change(change: (Draft) -> Draft) {
        val next = change(now)
        if (reserved.isEmpty()) return update(next)
        val held = reserved.mapTo(mutableSetOf()) { it.id }
        update(next.copy(tiles = next.tiles.filterNot { it.id in held }))
    }
}
