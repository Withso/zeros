package build.zeros.core.markdown

import java.math.BigDecimal
import java.math.BigInteger
import java.math.MathContext
import java.math.RoundingMode
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.log10

/** The lines behind a chart, and how high its numbers stand between them. */
public class ChartAxis internal constructor(
    numbers: List<Pair<Double, String>>,
    private val lowest: Double,
    private val highest: Double,
) {
    public data class Line(
        val words: String,
        val height: Float,
    )

    /** From the lowest to the highest. */
    public val lines: List<Line> = numbers.map { (number, words) -> Line(words, heightOf(number)) }

    /** 0 for the lowest number of the chart, 1 for its highest line. */
    public fun heightOf(number: Double): Float = ((number - lowest) / (highest - lowest)).toFloat()
}

/** Three or four lines at round numbers. What has a ground, such as a bar, begins at zero. */
public fun Block.Chart.toAxis(): ChartAxis {
    val (low, high) = range()
    val lowest = BigDecimal.valueOf(low)
    val highest = BigDecimal.valueOf(high)
    var ten = floor(log10(high - low)).toInt() - 1
    while (true) {
        for (digits in ROUND) {
            val step = BigDecimal(digits).scaleByPowerOfTen(ten)
            val first = lowest.divide(step, 0, RoundingMode.CEILING).toBigInteger()
            val last = highest.divide(step, 0, RoundingMode.CEILING).toBigInteger()
            val count = (last - first).toInt() + 1
            if (count <= MOST_LINES) return axis(step, first, count, low)
        }
        ten++
    }
}

private fun axis(
    step: BigDecimal,
    first: BigInteger,
    count: Int,
    lowest: Double,
): ChartAxis {
    val numbers = List(count) { step * (first + it.toBigInteger()).toBigDecimal() }
    return ChartAxis(numbers.map { it.toDouble() }.zip(lineWords(numbers, step)), lowest, numbers.last().toDouble())
}

/** Between which numbers the chart is drawn. The second one is always larger. */
private fun Block.Chart.range(): Pair<Double, Double> {
    val numbers =
        if (kind == Block.Chart.Kind.Stacked) {
            labels.indices.flatMap { place ->
                val (above, below) = series.mapNotNull { it.numbers[place] }.partition { it > 0 }
                listOf(above.sum(), below.sum())
            }
        } else {
            series.flatMap { it.numbers }.filterNotNull()
        }
    val all = if (kind == Block.Chart.Kind.Line && numbers.isNotEmpty()) numbers else numbers + 0.0
    val low = all.min()
    val high = all.max()
    val largest = maxOf(abs(low), abs(high))
    return when {
        largest < SMALLEST -> (if (kind == Block.Chart.Kind.Line) -1.0 else 0.0) to 1.0

        high - low > largest * SAME -> low to high

        // A straight line stands in the middle.
        else -> low - largest / 2 to high + largest / 2
    }
}

/** All in the same way, and none rounded: "0.5" and "1.0", or "2.5K" and "5.0K". */
private fun lineWords(
    numbers: List<BigDecimal>,
    step: BigDecimal,
): List<String> {
    val largest = numbers.maxOf { it.abs() }
    if (largest >= HUGE || step < TINY) return numbers.map { it.withPower() }
    val short =
        THOUSANDS.entries
            .filter { (_, unit) -> largest >= FROM_SHORT && largest >= unit }
            .map { (sign, unit) -> Triple(sign, unit, digitsBehind(step.divide(unit))) }
            .lastOrNull { (_, _, digits) -> digits <= 1 }
    val (sign, unit, digits) = short ?: Triple("", BigDecimal.ONE, digitsBehind(step))
    return numbers.map { if (it.signum() == 0) "0" else it.divide(unit).setScale(digits).grouped() + sign }
}

private fun digitsBehind(number: BigDecimal): Int = number.stripTrailingZeros().scale().coerceAtLeast(0)

/** The numbers of a chart as a table: a row for each label. */
public fun Block.Chart.toTable(): Block.Table {
    val behind = if (unit == null) "" else " ($unit)"
    return Block.Table(
        head = (listOf(axis) + series.map { it.name + behind }).map { listOf(Span(it)) },
        rows =
            labels.mapIndexed { place, label ->
                (
                    listOf(
                        label,
                    ) + series.map { it.numbers[place]?.let(::numberWords) ?: NOTHING }
                ).map { listOf(Span(it)) }
            },
    )
}

/** As a person reads it: "1007", "48,210", "0.8", "0.00123". */
public fun numberWords(number: Double): String {
    val exact = BigDecimal.valueOf(number)
    val size = exact.abs()
    return when {
        size.signum() == 0 -> "0"
        size >= HUGE || size < TINY -> exact.round(MathContext(DIGITS)).withPower()
        size < BigDecimal.ONE -> exact.round(MathContext(DIGITS)).stripTrailingZeros().grouped()
        else -> exact.setScale(DIGITS_BEHIND, RoundingMode.HALF_UP).stripTrailingZeros().grouped()
    }
}

/** "1.9 s", "12%". */
public fun withUnit(
    words: String,
    unit: String?,
): String =
    when (unit) {
        null -> words
        "%" -> "$words%"
        else -> "$words $unit"
    }

/** Four digits stay together, or a year would look like an amount. */
internal fun BigDecimal.grouped(): String {
    val plain = toPlainString()
    val whole = plain.substringBefore('.').removePrefix("-")
    if (whole.length <= UNGROUPED) return plain
    val groups =
        whole
            .reversed()
            .chunked(3)
            .joinToString(",")
            .reversed()
    return (if (signum() < 0) "-" else "") + groups + plain.removePrefix("-").removePrefix(whole)
}

/** "1.5e-7", for a number with too many zeros. */
private fun BigDecimal.withPower(): String {
    if (signum() == 0) return "0"
    val power = precision() - scale() - 1
    return movePointLeft(power).stripTrailingZeros().toPlainString() + "e$power"
}

/** Stands where a number is missing. */
internal const val NOTHING = "—"

private const val MOST_LINES = 4
private const val DIGITS = 3
private const val DIGITS_BEHIND = 2
private const val UNGROUPED = 4

/** Numbers that are closer together than this are one, and only the computer sees a difference. */
private const val SAME = 1e-9

/** Half of the smallest numbers would be zero. */
private const val SMALLEST = 1e-100
private val ROUND = listOf("1", "2", "2.5", "5")
private val HUGE = BigDecimal("1e15")
private val TINY = BigDecimal("1e-6")
private val FROM_SHORT = BigDecimal(10_000)
private val THOUSANDS =
    mapOf("K" to BigDecimal("1e3"), "M" to BigDecimal("1e6"), "B" to BigDecimal("1e9"), "T" to BigDecimal("1e12"))
