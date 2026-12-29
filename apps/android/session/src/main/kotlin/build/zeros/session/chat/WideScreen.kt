package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Target
import build.zeros.core.markdown.toTable
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosIconButton
import build.zeros.design.ZerosType
import build.zeros.session.R
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** A table alone, as large as it wants to be. */
@Composable
public fun WideTable(
    table: Block.Table,
    /** When the answer came that it stands in, as "10:06". */
    time: String?,
    onOpen: (Target) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    title: String = stringResource(R.string.chat_text_table),
) {
    WideScreen(title, time, rememberCopying(table), onClose, modifier) {
        BoxWithConstraints {
            // Two edges of 16 beside the table, and its own two lines.
            val columns = rememberColumns(table.head, table.rows, room = maxWidth - 34.dp, limit = 320.dp)
            MovingPane(contentPadding = wideEdges()) {
                item { TableHead(table.head, columns, onOpen, Modifier.boxPart(isFirst = true, table.rows.isEmpty())) }
                items(table.rows.size) { index ->
                    val isLast = index == table.rows.lastIndex
                    TableRow(table.rows[index], columns, 11.dp, !isLast, onOpen, Modifier.boxPart(false, isLast))
                }
            }
        }
    }
}

/** The numbers of a chart as a table. */
@Composable
internal fun WideChart(
    chart: Block.Chart,
    time: String?,
    onOpen: (Target) -> Unit,
    onClose: () -> Unit,
) {
    val table = remember(chart) { chart.toTable() }
    WideTable(table, time, onOpen, onClose, title = chart.title.ifEmpty { stringResource(R.string.chat_text_table) })
}

/** Code alone, with all its lines. */
@Composable
public fun WideCode(
    code: Block.Code,
    /** When the answer came that it stands in, as "10:06". */
    time: String?,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val text = code.shown
    val copying = rememberCopying(stringResource(R.string.chat_text_copy_code)) { text }
    WideScreen(code.title(), time, copying, onClose, modifier) {
        val drawn = remember(text) { text.withoutTabs() }
        val plain = remember(drawn) { drawn.lines().map { AnnotatedString(it.upTo(LONGEST_DRAWN)) } }
        // The colors of long code take a moment, and its words don't wait for them.
        val lines by produceState(plain, plain, code.language) {
            value = withContext(Dispatchers.Default) { codeText(drawn, code.language).byLine() }
        }
        val width = longestLine(plain)
        BoxWithConstraints {
            val room = maxOf(width + 24.dp, maxWidth - 34.dp)
            MovingPane(contentPadding = wideEdges()) {
                items(lines.size) { index ->
                    val isFirst = index == 0
                    val isLast = index == lines.lastIndex
                    Text(
                        lines[index],
                        Modifier
                            .boxPart(isFirst, isLast)
                            .widthIn(min = room)
                            .padding(horizontal = 12.dp)
                            .padding(top = if (isFirst) 8.dp else 0.dp, bottom = if (isLast) 8.dp else 0.dp)
                            .lineAt(index, ZerosType.code),
                        ZerosColors.fg2,
                        softWrap = false,
                        style = ZerosType.code,
                    )
                }
            }
        }
    }
}

@Composable
private fun WideScreen(
    title: String,
    time: String?,
    copying: Copying,
    onClose: () -> Unit,
    modifier: Modifier,
    content: @Composable () -> Unit,
) {
    Column(modifier.fillMaxSize().background(ZerosColors.bg1)) {
        PageBar(
            title,
            onClose,
            details = { if (time != null) PageDetails(stringResource(R.string.chat_text_from_answer, time)) },
            icon = R.drawable.ic_chat_failed,
            label = stringResource(R.string.chat_text_close),
        ) { ZerosIconButton(copying.icon, copying.label, copying::start, size = 19.dp) }
        content()
    }
}

@Composable
private fun wideEdges(): PaddingValues {
    val bottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    return PaddingValues(start = 16.dp, top = 4.dp, end = 16.dp, bottom = bottom + 16.dp)
}

/** One line of a box that is too long to be drawn as a whole: the ground, the lines at its sides, its round ends. */
private fun Modifier.boxPart(
    isFirst: Boolean,
    isLast: Boolean,
): Modifier =
    clipToBounds()
        .drawBehind {
            val line = 1.dp.toPx()
            val round = CornerRadius(12.dp.toPx())
            // Where the box goes on, its round end lies outside of this line and is cut off.
            val above = if (isFirst) 0f else round.y
            val below = if (isLast) 0f else round.y
            val whole = Size(size.width, size.height + above + below)
            drawRoundRect(ZerosColors.bg3, Offset(0f, -above), whole, round)
            drawRoundRect(
                ZerosColors.border2,
                Offset(line / 2, line / 2 - above),
                Size(whole.width - line, whole.height - line),
                CornerRadius(round.x - line / 2),
                Stroke(line),
            )
        }.padding(start = 1.dp, top = if (isFirst) 1.dp else 0.dp, end = 1.dp, bottom = if (isLast) 1.dp else 0.dp)

/** How wide the longest line is, without laying out every one. All letters of the typeface are equally wide. */
@Composable
internal fun longestLine(
    lines: List<CharSequence>,
    /** How many letters stand before each line. */
    before: Int = 0,
): Dp {
    val columns = remember(lines) { widest(lines) }
    return codeWidth(columns + before)
}

internal fun widest(lines: List<CharSequence>): Int =
    lines.maxOfOrNull { it.columns(TextRange(0, minOf(it.length, LONGEST_DRAWN + 1))) } ?: 0

@Composable
internal fun codeWidth(columns: Int): Dp {
    val measurer = rememberTextMeasurer(cacheSize = 1)
    val density = LocalDensity.current
    return remember(columns, measurer, density) {
        val letter = measurer.measure("0".repeat(100), ZerosType.code, softWrap = false).size.width / 100f
        with(density) { (columns * letter).coerceAtMost(WIDEST).toDp() }
    }
}

/** Every line with its colors, in one pass over the whole. */
private fun AnnotatedString.byLine(): List<AnnotatedString> {
    val lines = mutableListOf<AnnotatedString>()
    var first = 0
    var start = 0
    while (start <= length) {
        val end = text.indexOf('\n', start).let { if (it < 0) length else it }
        val stop = minOf(end, start + LONGEST_DRAWN)
        while (first < spanStyles.size && spanStyles[first].end <= start) first++
        val inside = mutableListOf<AnnotatedString.Range<SpanStyle>>()
        var next = first
        while (next < spanStyles.size && spanStyles[next].start < stop) {
            val style = spanStyles[next++]
            inside += style.copy(start = maxOf(style.start, start) - start, end = minOf(style.end, stop) - start)
        }
        lines += AnnotatedString(text.substring(start, end).upTo(LONGEST_DRAWN), inside)
        start = end + 1
    }
    return lines
}

/** A longer line wouldn't fit into one layout. */
internal const val LONGEST_DRAWN = 4_000

/** In pixels. Compose can't lay out anything that is much wider. */
private const val WIDEST = 250_000f
