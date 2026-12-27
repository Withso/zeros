package build.zeros.core.turns

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Block.Chart.Series
import build.zeros.core.markdown.NOTHING
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.grouped
import build.zeros.core.markdown.numberWords
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.math.BigDecimal
import java.math.RoundingMode
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.sqrt

/** The rows of a document, which all its charts, tables and metrics share. */
internal class PresentedData(
    document: JsonObject,
) {
    private data class Cell(
        /** As a name in a chart. */
        val name: String,
        val number: Double?,
    ) {
        val words: String get() = number?.let(::numberWords) ?: name
    }

    /** A number that the person can change on the Mac, and what it does to a column. */
    class Slider(
        val name: String,
        val value: Double,
        val input: Int,
        val output: String,
        val operation: String,
    )

    class Measured(
        val words: String,
        /** Says what [words] are of. */
        val detail: String,
        val takesUnit: Boolean,
    )

    /** Null for one without a name, which nothing can ask for. */
    private val columns =
        document["columns"]
            .elements
            .orEmpty()
            .take(MOST_COLUMNS)
            .mapTo(ArrayList()) { it.string }

    /** Each one makes a new column, which the next one can use. */
    val sliders: List<Slider> =
        document["controls"].elements.orEmpty().take(MOST_SLIDERS).mapNotNull { control ->
            control.fields?.let(::slider)?.also { columns += it.output }
        }

    private val rows: List<List<Cell?>> =
        document["rows"]
            .elements
            .orEmpty()
            .take(MOST_ROWS)
            .mapNotNull { it.elements?.let(::row) }

    /** Tables have most of them in common. */
    private val cells: List<List<List<Span>>> by lazy(LazyThreadSafetyMode.NONE) {
        rows.map { row -> row.map { listOf(Span(it?.words ?: NOTHING)) } }
    }

    private fun slider(control: JsonObject): Slider? {
        val operation = control["operation"].string?.takeIf { it in OPERATIONS } ?: return null
        val input = columns.indexOf(control["input"].string ?: return null)
        val output = control["output"].string?.takeIf { it !in columns } ?: return null
        val name = control["label"].label ?: output
        return Slider(name, control["value"].number ?: return null, input, output, operation).takeIf { input >= 0 }
    }

    private fun row(cells: List<JsonElement>): List<Cell?> {
        val row = MutableList(columns.size - sliders.size) { cells.getOrNull(it)?.let(::cell) }
        for (slider in sliders) {
            val number = row[slider.input]?.number
            val computed = number?.let { OPERATIONS.getValue(slider.operation)(it, slider.value) }
            row += computed?.takeIf { it.isFinite() }?.let(::cell)
        }
        return row
    }

    private fun cell(value: JsonElement): Cell? = value.string?.let { Cell(it, null) } ?: value.number?.let(::cell)

    private fun cell(number: Double): Cell {
        val exact = BigDecimal.valueOf(number).stripTrailingZeros().toPlainString()
        return Cell(if (exact.length <= LONGEST_NUMBER) exact else "$number", number)
    }

    private fun numbers(column: Int): List<Double?> = rows.map { it[column]?.number }

    private fun column(name: String?): Int? = columns.indexOf(name ?: return null).takeIf { it >= 0 }

    /** All columns if none are named. Null if there is nothing to show. */
    fun table(names: List<String?>?): Block.Table? {
        val shown = names?.mapNotNull(::column)?.distinct() ?: columns.indices.filter { columns[it] != null }
        if (shown.isEmpty() || rows.isEmpty()) return null
        return Block.Table(
            head = shown.map { listOf(Span(columns[it].orEmpty())) },
            rows = cells.map { row -> shown.map(row::get) },
        )
    }

    /** Null for a chart that can only be shown as a table. */
    fun chart(
        part: JsonObject,
        title: String,
    ): Block.Chart? {
        val x = column(part["x"].string) ?: return null
        val kind = part["chart"].string
        // These two have one column.
        val most = if (kind == "histogram" || kind == "waterfall") 1 else MOST_COLUMNS
        val y =
            part
                .columns("y")
                .mapNotNull(::column)
                .distinct()
                .take(most)
        val numbers = y.flatMap(::numbers).filterNotNull()
        if (numbers.isEmpty() || numbers.any { abs(it) > LARGEST }) return null
        val unit = part["unit"].label
        val axis = columns[x].orEmpty()

        fun chart(shape: Block.Chart.Kind): Block.Chart? {
            val group = column(part["group"].string)
            val labels = rows.map { it[x].name }.distinct()
            return series(labels, x, y, group)?.let { Block.Chart(title, unit, shape, axis, labels, it) }
        }
        return when (kind) {
            "line" -> chart(Block.Chart.Kind.Line)
            "area" -> chart(Block.Chart.Kind.Area)
            "bar" -> chart(Block.Chart.Kind.Bar)
            "stacked" -> chart(Block.Chart.Kind.Stacked)
            "histogram" -> histogram(title, unit, y.single())
            "waterfall" -> steps(title, unit, x, y.single())
            else -> null
        }
    }

    /** What stands at the same place is added up. Null for more lines than have a color. */
    private fun series(
        labels: List<String>,
        x: Int,
        y: List<Int>,
        group: Int?,
    ): List<Series>? {
        val places = labels.withIndex().associate { (place, label) -> label to place }
        val parts = if (group == null) listOf(null) else rows.map { it[group].name }.distinct()
        if (parts.size * y.size > Block.Chart.MOST_SERIES) return null
        val sums = parts.associateWith { y.map { arrayOfNulls<Double>(labels.size) } }
        for (row in rows) {
            val ofPart = sums.getValue(group?.let { row[it].name })
            val place = places.getValue(row[x].name)
            for ((column, sum) in y.zip(ofPart)) row[column]?.number?.let { sum[place] = (sum[place] ?: 0.0) + it }
        }
        return sums.flatMap { (part, ofPart) ->
            y.zip(ofPart) { column, sum ->
                val name = columns[column].orEmpty()
                Series(
                    if (part == null) {
                        name
                    } else if (y.size == 1) {
                        part
                    } else {
                        "$part · $name"
                    },
                    sum.asList(),
                )
            }
        }
    }

    /** How many numbers lie in each of some equal ranges. */
    private fun histogram(
        title: String,
        unit: String?,
        y: Int,
    ): Block.Chart {
        val numbers = numbers(y).filterNotNull()
        val low = numbers.min()
        val range = numbers.max() - low
        val count = if (range > 0) ceil(sqrt(numbers.size.toDouble())).toInt().coerceAtMost(MOST_RANGES) else 1
        val width = (range / count).takeIf { it > 0 } ?: 1.0
        val times = DoubleArray(count)
        for (number in numbers) times[floor((number - low) / width).toInt().coerceIn(0, count - 1)]++
        val ends = endWords(List(count + 1) { low + it * width }, width)
        return Block.Chart(
            title = title,
            unit = null,
            kind = Block.Chart.Kind.Bar,
            axis = columns[y].orEmpty(),
            labels = List(count) { listOfNotNull("${ends[it]} – ${ends[it + 1]}", unit).joinToString(" ") },
            series = listOf(Series("Frequency", times.asList())),
        )
    }

    /** With enough digits that no two ends look the same. */
    private fun endWords(
        ends: List<Double>,
        width: Double,
    ): List<String> {
        val digits = (1 - floor(log10(width)).toInt()).coerceAtLeast(0)
        if (digits > MOST_DIGITS) return ends.map { "$it" }
        val short = ends.map(::numberWords)
        if (digits <= USUAL_DIGITS && short.distinct().size == ends.size) return short
        return ends.map {
            BigDecimal
                .valueOf(it)
                .setScale(digits, RoundingMode.HALF_UP)
                .stripTrailingZeros()
                .grouped()
        }
    }

    /** By how much each step goes up or down. */
    private fun steps(
        title: String,
        unit: String?,
        x: Int,
        y: Int,
    ) = Block.Chart(
        title = title,
        unit = unit,
        kind = Block.Chart.Kind.Bar,
        axis = columns[x].orEmpty(),
        labels = rows.map { it[x].name },
        series = listOf(Series(columns[y].orEmpty(), numbers(y))),
    )

    /**
     * A number over a whole column, computed as on the Mac. The rows are ordered by the column [period]. Null if the
     * column or the way isn't known.
     */
    fun measured(
        name: String,
        aggregate: String,
        period: String?,
    ): Measured? {
        val column = column(name) ?: return null
        val all = numbers(column)
        val present = all.filterNotNull()
        return when (aggregate) {
            "sum" -> measured(sum(all), "Total")
            "mean" -> measured(sum(all)?.div(present.size), "Average")
            "min" -> measured(present.minOrNull(), "Lowest")
            "max" -> measured(present.maxOrNull(), "Highest")
            "count" -> measured(rows.count { it[column] != null }.toDouble(), "Count")
            "last" -> last(column, column(period) ?: 0)
            "change" -> change(column, column(period) ?: 0)
            else -> null
        }
    }

    private fun measured(
        number: Double?,
        how: String,
    ) = Measured(said(number), "$how of ${rows.size} ${if (rows.size == 1) "row" else "rows"}", number != null)

    private fun last(
        column: Int,
        period: Int,
    ): Measured {
        val number = trend(column, period).lastOrNull { it != null }
        val latest = rows.lastPeriod(period)
        return Measured(said(number), listOfNotNull("Latest", latest).joinToString(" · "), number != null)
    }

    private fun change(
        column: Int,
        period: Int,
    ): Measured {
        val present = trend(column, period).filterNotNull()
        val first = present.firstOrNull()?.takeIf { it != 0.0 }
        val change = first?.let { (present.last() - it) / abs(it) * 100 }?.takeIf { it.isFinite() }
        val words = if (change == null) NOTHING else (if (change > 0) "+" else "") + numberWords(change) + "%"
        val between = listOfNotNull(rows.firstOrNull()?.get(period).name, rows.lastPeriod(period))
        return Measured(words, between.joinToString(" to "), takesUnit = false)
    }

    /** Rows may have the same period once for each category. Together they are one number. */
    private fun trend(
        column: Int,
        period: Int,
    ): List<Double?> =
        if (column == period) {
            numbers(column)
        } else {
            rows.groupBy({ it[period].name }, { it[column]?.number }).values.map(::sum)
        }

    /** The last one that is new. */
    private fun List<List<Cell?>>.lastPeriod(period: Int): String? = map { it[period].name }.distinct().lastOrNull()

    private fun said(number: Double?): String = number?.let(::numberWords) ?: NOTHING

    private val Cell?.name: String get() = this?.name ?: NOTHING

    private companion object {
        val OPERATIONS: Map<String, (Double, Double) -> Double> =
            mapOf(
                "add" to Double::plus,
                "subtract" to Double::minus,
                "multiply" to Double::times,
                "divide" to Double::div,
                "percent" to { number, percent -> number * (1 + percent / 100) },
            )

        /** The columns that a part names. */
        fun JsonObject.columns(key: String): List<String?> = this[key].elements.orEmpty().map { it.string }

        /** Null if there is nothing to add up. */
        fun sum(numbers: List<Double?>): Double? {
            val present = numbers.filterNotNull()
            return if (present.isEmpty()) null else present.sum().takeIf { it.isFinite() }
        }

        const val MOST_COLUMNS = 32
        const val MOST_ROWS = 2000
        const val MOST_SLIDERS = 6
        const val MOST_RANGES = 24
        const val MOST_DIGITS = 12

        /** Every number has this many behind the point. */
        const val USUAL_DIGITS = 2
        const val LONGEST_NUMBER = 21

        /** Nobody measures more than this, and sums of such numbers are still numbers. */
        const val LARGEST = 1e100
    }
}
