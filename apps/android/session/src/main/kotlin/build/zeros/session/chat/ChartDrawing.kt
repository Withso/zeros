package build.zeros.session.chat

import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.toAxis
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sign

/** One line has the color of words. Several ones have colors that also color-blind people can tell apart. */
internal fun Block.Chart.color(index: Int): Color =
    if (series.size == 1) ZerosColors.fg1 else COLORS[index % COLORS.size]

/** A chart in its place of [width] pixels: everything is laid out and measured once, and then only drawn. */
internal class ChartDrawing(
    private val chart: Block.Chart,
    private val width: Float,
    density: Density,
    private val measurer: TextMeasurer,
) : Density by density {
    private class Words(
        val layout: TextLayoutResult,
        val place: Offset,
    )

    private class Shape(
        val path: Path,
        val color: Color,
        val isLine: Boolean,
    )

    private val axis = chart.toAxis()
    private val hasBars = chart.kind == Block.Chart.Kind.Bar || chart.kind == Block.Chart.Kind.Stacked
    private val top = 20.dp.toPx()
    private val bottom = 116.dp.toPx()
    private val grid = axis.lines.map { yOf(it.height) }
    private val words = mutableListOf<Words>()
    private val shapes = mutableListOf<Shape>()
    private val dots = mutableListOf<Triple<Offset, Float, Color>>()

    /** Where the lines begin, behind the longest number. */
    private val left: Float

    /** Between one place and the next. */
    private val step: Float

    val height: Float

    init {
        val numbers = axis.lines.map { measure(it.words) }
        left = max(24.dp.toPx(), (numbers.maxOfOrNull { it.size.width } ?: 0) + 10.dp.toPx())
        numbers.forEachIndexed { index, number ->
            words += Words(number, Offset(0f, grid[index] + HALF_DIGIT * LABEL.fontSize.toPx() - number.firstBaseline))
        }
        val count = chart.labels.size
        step =
            if (hasBars) {
                (width - left) / count.coerceAtLeast(1)
            } else {
                (width - left - 2 * DOT.toPx()) /
                    max(1, count - 1)
            }
        height = addLabels()
        when (chart.kind) {
            Block.Chart.Kind.Line, Block.Chart.Kind.Area -> addLines()
            Block.Chart.Kind.Bar -> addBars()
            Block.Chart.Kind.Stacked -> addStacks()
        }
    }

    fun DrawScope.draw() {
        for (y in grid) {
            drawRect(
                ZerosColors.border2,
                Offset(left, y - LINE.toPx() / 2),
                Size(this@ChartDrawing.width - left, LINE.toPx()),
            )
        }
        val stroke = Stroke(2.dp.toPx(), join = StrokeJoin.Round)
        for (shape in shapes) {
            if (shape.isLine) drawPath(shape.path, shape.color, style = stroke) else drawPath(shape.path, shape.color)
        }
        for ((place, radius, color) in dots) drawCircle(color, radius, place)
        for (word in words) drawText(word.layout, ZerosColors.fg3, word.place)
    }

    private fun yOf(height: Float): Float = bottom - height * (bottom - top)

    private fun yOf(number: Double): Float = yOf(axis.heightOf(number))

    /** The middle of a place. A single one stands in the middle of everything. */
    private fun xOf(place: Int): Float =
        when {
            hasBars -> left + (place + .5f) * step
            chart.labels.size == 1 -> (left + width) / 2
            else -> left + DOT.toPx() + place * step
        }

    // Words

    private fun measure(
        text: String,
        most: Float = Float.POSITIVE_INFINITY,
        lines: Int = 1,
    ): TextLayoutResult {
        val room = if (most.isInfinite()) Constraints() else Constraints(maxWidth = most.toInt().coerceAtLeast(0))
        // Nothing longer fits on a phone.
        return measurer.measure(text.take(LONGEST), LABEL, TextOverflow.Ellipsis, maxLines = lines, constraints = room)
    }

    /** Puts the names of the places below the chart, and gives the height of everything. */
    private fun addLabels(): Float {
        val shown = namesOfBars() ?: namesOfEnds()
        // Bars stand on their names, a line is further away from them.
        val space = if (hasBars) 8.dp.toPx() + 2 * LABEL.fontSize.toPx() * HALF_DIGIT else 30.dp.toPx()
        val baseline = bottom + space
        for ((layout, x) in shown) words += Words(layout, Offset(x, baseline - layout.firstBaseline))
        val below = shown.maxOfOrNull { (layout, _) -> layout.size.height - layout.firstBaseline } ?: 0f
        return baseline + max(4.dp.toPx(), below)
    }

    /** Null if one of them has no room below its bar. */
    private fun namesOfBars(): List<Pair<TextLayoutResult, Float>>? {
        if (!hasBars || chart.labels.size > MOST_NAMES) return null
        val room = step - 6.dp.toPx()
        return chart.labels.mapIndexed { place, label ->
            val name = measure(label, room, lines = 2)
            if (name.hasVisualOverflow || name.multiParagraph.minIntrinsicWidth > room) return null
            name to xOf(place) - name.size.width / 2f
        }
    }

    private fun namesOfEnds(): List<Pair<TextLayoutResult, Float>> {
        val first = chart.labels.firstOrNull() ?: return emptyList()
        if (chart.labels.size ==
            1
        ) {
            return listOf(measure(first, width - left).let { it to xOf(0) - it.size.width / 2f })
        }
        val last = chart.labels.last()
        val space = 16.dp.toPx()
        val natural = listOf(first, last).map { measure(it) }
        val half = (width - left - space) / 2
        val (start, end) =
            if (natural.sumOf { it.size.width } + space <=
                width - left
            ) {
                natural
            } else {
                listOf(first, last).map { measure(it, half) }
            }
        return listOf(start to left, end to width - end.size.width)
    }

    // Lines

    private fun addLines() {
        for ((index, series) in chart.series.withIndex()) {
            val color = chart.color(index)
            val line = Path()
            val ground = Path()
            for (run in series.numbers.runs()) {
                val points = run.map { Offset(xOf(it), yOf(series.numbers[it] ?: 0.0)) }
                line.follow(points)
                if (points.size == 1) dots += Triple(points.single(), 2.dp.toPx(), color)
                if (chart.kind == Block.Chart.Kind.Area && points.size > 1) {
                    ground.follow(points)
                    ground.lineTo(points.last().x, yOf(0.0))
                    ground.lineTo(points.first().x, yOf(0.0))
                    ground.close()
                }
            }
            if (!ground.isEmpty) shapes.add(0, Shape(ground, color.copy(alpha = GROUND), isLine = false))
            shapes += Shape(line, color, isLine = true)
            val last = series.numbers.indexOfLast { it != null }
            if (chart.series.size == 1 && last >= 0) {
                dots += Triple(Offset(xOf(last), yOf(series.numbers[last] ?: 0.0)), DOT.toPx(), color)
            }
        }
    }

    private fun Path.follow(points: List<Offset>) {
        moveTo(points.first().x, points.first().y)
        for (point in points.drop(1)) lineTo(point.x, point.y)
    }

    /** The places between two gaps. */
    private fun List<Double?>.runs(): List<List<Int>> {
        val runs = mutableListOf<MutableList<Int>>()
        for ((place, number) in withIndex()) {
            if (number == null) continue
            if (runs.lastOrNull()?.last() == place - 1) runs.last() += place else runs += mutableListOf(place)
        }
        return runs
    }

    // Bars

    private fun addBars() {
        val count = chart.series.size
        val gap = if (step > count * 8.dp.toPx()) GAP.toPx() else 0f
        val bar = ((step * FILLED - gap * (count - 1)) / count).coerceIn(min(1f, step / count), WIDEST.toPx())
        val all = bar * count + gap * (count - 1)
        chart.series.forEachIndexed { index, series ->
            val path = Path()
            series.numbers.forEachIndexed { place, number ->
                if (number == null || number == 0.0) return@forEachIndexed
                path.addBar(xOf(place) - all / 2 + index * (bar + gap), bar, yOf(0.0), yOf(number), isEnd = true)
            }
            shapes += Shape(path, chart.color(index), isLine = false)
        }
    }

    /** What is above zero grows up from there, and what is below it grows down. */
    private fun addStacks() {
        val bar = (step * FILLED).coerceIn(min(1f, step), WIDEST.toPx())
        val paths = chart.series.map { Path() }
        for (place in chart.labels.indices) {
            for (side in listOf(1.0, -1.0)) {
                val parts = chart.series.indices.filter { chart.series[it].numbers[place]?.sign == side }
                var sum = 0.0
                for (index in parts) {
                    val from = yOf(sum)
                    sum += chart.series[index].numbers[place] ?: 0.0
                    val to = yOf(sum)
                    val gap = if (index == parts.first() || abs(to - from) < 2 * GAP.toPx()) 0f else GAP.toPx()
                    val start = from - gap * side.toFloat()
                    paths[index].addBar(xOf(place) - bar / 2, bar, start, to, isEnd = index == parts.last())
                }
            }
        }
        paths.forEachIndexed { index, path -> shapes += Shape(path, chart.color(index), isLine = false) }
    }

    /** It is round only where it ends, and at least so high that it can be seen. */
    private fun Path.addBar(
        x: Float,
        width: Float,
        from: Float,
        to: Float,
        isEnd: Boolean,
    ) {
        val isUp = to <= from
        val end = if (isUp) min(to, from - LINE.toPx()) else max(to, from + LINE.toPx())
        val bar = Rect(x, min(from, end), x + width, max(from, end))
        val round = CornerRadius(minOf(4.dp.toPx(), width / 2, bar.height))
        val above = if (isEnd && isUp) round else CornerRadius.Zero
        val below = if (isEnd && !isUp) round else CornerRadius.Zero
        if (isEnd && width > 2.dp.toPx()) addRoundRect(RoundRect(bar, above, above, below, below)) else addRect(bar)
    }

    private companion object {
        val DOT = 4.dp
        val LINE = 1.dp
        val GAP = 2.dp
        val WIDEST = 24.dp

        /** Of a place, by its bars. */
        const val FILLED = .62f

        /** From the baseline to the middle of a digit, of the font size. */
        const val HALF_DIGIT = .36f
        const val GROUND = .12f
        const val MOST_NAMES = 16
        const val LONGEST = 100

        val LABEL = ZerosType.note.copy(fontSize = 11.sp, lineHeight = 14.sp, textAlign = TextAlign.Center)
    }
}

private val COLORS =
    with(ZerosColors) { listOf(accent, orangeText, fg1, violetText, greenText, yellowText, redText, fg3) }
