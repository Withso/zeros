package build.zeros.composer.field

import build.zeros.composer.ComposerActions
import build.zeros.composer.ComposerState
import build.zeros.composer.Over
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent

/** A picture and a text open here, everything else where it comes from or in an app that shows it. */
internal fun ComposerState.openTile(
    tile: Tile,
    actions: ComposerActions,
) {
    val content = tile.content
    over =
        when {
            tile.picture != null && !content.isFilm -> Over.Picture(tile.id)
            content is TileContent.PastedText -> Over.Text(tile.id)
            else -> null
        }
    if (over == null) actions.open(content)
}
