package build.zeros.composer.over

import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import build.zeros.composer.field.longWordEnds
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosSheet
import build.zeros.design.ZerosType

/** The words of a tile, such as a long text that was pasted. */
@Composable
internal fun TextSheet(
    tile: Tile?,
    onClose: () -> Unit,
) {
    ZerosSheet(
        shown = tile?.content as? TileContent.PastedText,
        title = { nameOf(it) },
        onClose = onClose,
    ) { content ->
        for (piece in content.text.pieces()) {
            item { SelectionContainer { Text(piece, color = ZerosColors.fg1, style = ZerosType.text) } }
        }
    }
}

/** A very long text can't be drawn at once. A line with a word that is too long stands in pieces of its own. */
internal fun String.pieces(): List<String> =
    buildList {
        val lines = mutableListOf<String>()

        fun close() {
            if (lines.isNotEmpty()) add(lines.joinToString("\n"))
            lines.clear()
        }
        for (line in lineSequence()) {
            val ends = line.longWordEnds()
            if (ends.isEmpty()) {
                lines += line
                if (lines.size == LINES) close()
            } else {
                close()
                (listOf(0) + ends + line.length).zipWithNext(line::substring).forEach(::add)
            }
        }
        close()
    }

private const val LINES = 40
