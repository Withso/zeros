package build.zeros.session.chat

import android.content.ClipData
import android.text.Html
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.session.R

/** A table in a box. One that is wider moves sideways inside it. */
@Composable
internal fun TableBox(
    table: Block.Table,
    onOpen: (Target) -> Unit,
    onOpenWide: () -> Unit,
    modifier: Modifier = Modifier,
) {
    PartBox(stringResource(R.string.chat_text_table), rememberCopying(table), onOpenWide, modifier) {
        BoxWithConstraints {
            val place = rememberScrollState()
            val rows =
                remember(table) {
                    table.rows.take((BOX_CELLS / table.head.size.coerceAtLeast(1)).coerceIn(1, BOX_ROWS))
                }
            val columns = rememberColumns(table.head, rows, room = maxWidth, limit = 240.dp)
            Box(
                Modifier
                    .fillMaxWidth()
                    .fadesOut(place, isCut = rows.size < table.rows.size)
                    .horizontalScroll(place),
            ) {
                Column {
                    TableHead(table.head, columns, onOpen)
                    rows.forEachIndexed { index, row ->
                        TableRow(row, columns, 8.dp, hasLine = index < rows.lastIndex, onOpen)
                    }
                }
            }
        }
    }
}

@Composable
internal fun rememberCopying(table: Block.Table): Copying =
    rememberCopyingClip(stringResource(R.string.chat_text_copy_table)) {
        ClipData.newHtmlText("", table.withTabs(), table.toHtml())
    }

@Composable
internal fun TableHead(
    cells: List<List<Span>>,
    columns: Columns,
    onOpen: (Target) -> Unit,
    modifier: Modifier = Modifier,
) {
    Cells(modifier.lineBelow(ZerosColors.border2)) {
        shownHead(cells).zip(columns.widths).forEach { (cell, width) ->
            AnswerWords(cell, HEAD, ZerosColors.fg3, onOpen, Modifier.width(width).padding(columns.around(7.dp)))
        }
    }
}

@Composable
internal fun TableRow(
    cells: List<List<Span>>,
    columns: Columns,
    /** Above and below the words. */
    space: Dp,
    hasLine: Boolean,
    onOpen: (Target) -> Unit,
    modifier: Modifier = Modifier,
) {
    Cells(if (hasLine) modifier.lineBelow(ZerosColors.border1) else modifier) {
        cells.upToMost("…").zip(columns.widths).forEachIndexed { index, (cell, width) ->
            val plain =
                when (index) {
                    0 -> ZerosColors.fg1
                    MOST_COLUMNS -> ZerosColors.fg3
                    else -> ZerosColors.fg2
                }
            val color = stateColor(cell) ?: plain
            AnswerWords(cell, CELL, color, onOpen, Modifier.width(width).padding(columns.around(space)))
        }
    }
}

/** If there are too many columns, the last name says how many more the table has. */
@Composable
private fun shownHead(head: List<List<Span>>): List<List<Span>> {
    val more = head.size - MOST_COLUMNS
    if (more <= 0) return head
    return head.upToMost(pluralStringResource(R.plurals.chat_table_more_columns, more, more))
}

/** The cells that are drawn, and [rest] in the place of all others. */
private fun List<List<Span>>.upToMost(rest: String): List<List<Span>> =
    if (size <= MOST_COLUMNS) this else take(MOST_COLUMNS) + listOf(listOf(Span(rest)))

/** A screen reader says one row at a time. */
@Composable
private fun Cells(
    modifier: Modifier,
    content: @Composable () -> Unit,
) {
    Row(modifier.semantics(mergeDescendants = true) {}) { content() }
}

private fun Modifier.lineBelow(color: Color): Modifier =
    drawBehind { drawRect(color, Offset(0f, size.height - 1.dp.toPx())) }.padding(bottom = 1.dp)

/** Green or red for a cell that says nothing but how something went. */
private fun stateColor(cell: List<Span>): Color? =
    when (cell.joinToString("") { it.text }.trim().lowercase()) {
        "passed", "success", "ok", "done" -> ZerosColors.greenText
        "failed", "error" -> ZerosColors.redText
        else -> null
    }

/** How wide each column of a table is. */
@Immutable
internal class Columns(
    val widths: List<Dp>,
    /** Behind the words of each cell. */
    private val end: Dp,
) {
    /** The room around the words of a cell. */
    fun around(space: Dp): PaddingValues = PaddingValues(CELL_START, space, end, space)
}

/** If all columns have enough [room] they share it. If not, the table moves sideways, and its columns stand apart. */
@Composable
internal fun rememberColumns(
    head: List<List<Span>>,
    rows: List<List<List<Span>>>,
    /** What the table fills at least. */
    room: Dp,
    /** From here on a cell breaks its words. */
    limit: Dp,
): Columns {
    val measurer = rememberTextMeasurer(cacheSize = 0)
    val density = LocalDensity.current
    val names = shownHead(head)
    return remember(names, rows, room, limit, density, measurer) {
        fun width(
            cell: List<Span>,
            style: TextStyle,
        ): Int {
            val words = words(cell, limit - CELL_EDGES, density, measurer) {}
            return measurer.measure(words.text, style, placeholders = words.placeholders).size.width
        }
        val natural =
            names.mapIndexed { column, name ->
                // Measuring every cell of a long table takes too long, and its longest ones are among the widest.
                val longest =
                    rows
                        .mapNotNull { if (column < MOST_COLUMNS) it.getOrNull(column) else null }
                        .sortedByDescending { cell -> cell.sumOf { it.text.length } }
                        .take(MEASURED)
                maxOf(width(name, HEAD), longest.maxOfOrNull { width(it, CELL) } ?: 0)
            }
        with(density) {
            // Each side is rounded by itself. Rounded together they can be a pixel less, and then a word breaks.
            fun edges(end: Dp): Int = CELL_START.roundToPx() + end.roundToPx()
            val near = CELL_EDGES - CELL_START
            val wished = natural.map { it + edges(near) }
            val narrow = wished.map { minOf(it, limit.roundToPx()) }
            if (narrow.sum() > room.roundToPx()) {
                val apart = edges(near + APART) - edges(near)
                Columns(narrow.map { (it + apart).toDp() }, end = near + APART)
            } else {
                val widths = shared(narrow, wished, room.roundToPx())
                Columns(widths.map { it.toDp() }, end = near)
            }
        }
    }
}

/** What is left of the [room] goes first to those that have to break their words, and then to all. */
private fun shared(
    narrow: List<Int>,
    natural: List<Int>,
    room: Int,
): List<Int> {
    val wished = narrow.zip(natural) { width, wish -> wish - width }
    val whole = narrow.grownBy(wished, minOf(room - narrow.sum(), wished.sum()))
    return whole.grownBy(whole, room - whole.sum())
}

/** Shares all of [more] out in the proportion of [shares]. */
private fun List<Int>.grownBy(
    shares: List<Int>,
    more: Int,
): List<Int> {
    val all = shares.sumOf { it.toLong() }
    if (more <= 0 || all == 0L) return this
    var seen = 0L
    var given = 0
    return zip(shares) { width, share ->
        seen += share
        val part = (more * seen / all).toInt() - given
        given += part
        width + part
    }
}

/** For a field that takes only text, and for a spreadsheet. */
private fun Block.Table.withTabs(): String =
    (listOf(head) + rows).joinToString("\n") { row ->
        row.joinToString("\t") { cell -> cell.joinToString("") { it.text }.replace(SPACES, " ") }
    }

private fun Block.Table.toHtml(): String =
    buildString {
        fun row(
            cells: List<List<Span>>,
            tag: String,
        ) {
            append("<tr>")
            for (cell in cells) append("<$tag>${Html.escapeHtml(cell.joinToString("") { it.text })}</$tag>")
            append("</tr>")
        }
        append("<table>")
        row(head, "th")
        for (cells in rows) row(cells, "td")
        append("</table>")
    }

private val SPACES = Regex("[\t\r\n]+")
private val CELL = ZerosType.small
private val HEAD = ZerosType.part.copy(lineHeight = 18.sp)
private val CELL_EDGES = 24.dp
private val CELL_START = 12.dp

/** So much more room is between the columns of a table that moves sideways. */
private val APART = 24.dp

/** So much of the table is in the box. The rest is one tap away. */
private const val BOX_CELLS = 400
private const val BOX_ROWS = 40

/** All that come after these are one last column that says so. They can still be copied. */
private const val MOST_COLUMNS = 100
private const val MEASURED = 8
