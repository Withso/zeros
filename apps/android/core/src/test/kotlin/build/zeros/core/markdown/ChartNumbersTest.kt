package build.zeros.core.markdown

import build.zeros.core.markdown.Block.Chart.Kind
import build.zeros.core.markdown.Block.Chart.Series
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** The lines behind a chart, and its numbers in words. */
class ChartNumbersTest {
    private fun chart(
        vararg series: List<Double?>,
        kind: Kind = Kind.Line,
    ) = Block.Chart(
        title = "Start",
        unit = null,
        kind = kind,
        axis = "Build",
        labels = series.first().indices.map { "$it" },
        series = series.mapIndexed { index, numbers -> Series("S$index", numbers) },
    )

    private fun lines(
        vararg numbers: Double?,
        kind: Kind = Kind.Line,
    ) = chart(numbers.toList(), kind = kind).toAxis().lines.map { it.words }

    @Test
    fun `lines stand at round numbers`() {
        assertEquals(listOf("1.0", "1.5", "2.0"), lines(1.9, 1.82, 0.8))
        assertEquals(listOf("0", "20", "40"), lines(0.0, 38.0))
        assertEquals(listOf("-5", "0", "5"), lines(-5.0, 3.0))
        assertEquals(listOf("-10", "-5", "0"), lines(-12.0, -2.0))
        assertEquals(listOf("0", "2.5", "5.0", "7.5"), lines(0.0, 7.0))
        assertEquals(listOf("2000", "2010", "2020", "2030"), lines(1995.0, 2024.0))
    }

    @Test
    fun `no line is rounded`() {
        assertEquals(listOf("0", "0.0005", "0.0010"), lines(0.0, 0.001))
        assertEquals(listOf("0", "25K", "50K", "75K"), lines(0.0, 70_000.0))
        assertEquals(listOf("0", "2.5M", "5.0M", "7.5M"), lines(0.0, 6_800_000.0))
        // Only a few of many: in thousands, all of these would look the same.
        assertEquals(listOf("48,000", "48,005", "48,010"), lines(48_000.0, 48_010.0))
        assertEquals(listOf("1,000,000", "1,000,001", "1,000,002"), lines(1_000_000.0, 1_000_002.0))
        assertEquals(listOf("0", "5e-8", "1e-7"), lines(0.0, 1e-7))
        assertEquals(listOf("0", "5e19", "1e20"), lines(0.0, 1e20))
        assertEquals(lines(0.0, kind = Kind.Bar), lines(Double.MIN_VALUE, kind = Kind.Bar))
    }

    @Test
    fun `equal numbers stand in the middle`() {
        for (number in listOf(5.0, -5.0, 0.0, 1e-9, 123_456_789.0, Double.MIN_VALUE)) {
            assertTrue(chart(listOf(number, number)).toAxis().heightOf(number) in .3f..0.7f, "$number")
        }
        // The same for a person.
        assertEquals(lines(0.3, 0.3), lines(0.1 + 0.2, 0.3))
    }

    @Test
    fun `what has a ground begins at zero`() {
        for (kind in listOf(Kind.Area, Kind.Bar, Kind.Stacked)) {
            assertEquals(listOf("0", "5", "10"), lines(8.0, 9.0, kind = kind))
            assertEquals(listOf("-7.5", "-5.0", "-2.5", "0"), lines(-8.0, -9.0, kind = kind))
            assertEquals(0f, chart(listOf(8.0), kind = kind).toAxis().heightOf(0.0))
            assertEquals("0", lines(0.0, 0.0, null, kind = kind).first())
        }
    }

    @Test
    fun `a stack is as high as its parts together`() {
        val chart = chart(listOf(4.0, -1.0), listOf(5.0, -3.0), listOf(null, 2.0), kind = Kind.Stacked)
        assertEquals(listOf("0", "5", "10"), chart.toAxis().lines.map { it.words })
        assertEquals(0f, chart.toAxis().heightOf(-4.0))
    }

    @Test
    fun `every chart has three or four lines, and all its numbers between them`() {
        val random = Random(7)
        repeat(3_000) {
            val size = Math.pow(10.0, random.nextInt(-12, 18).toDouble())
            val numbers = List(5) { (random.nextDouble() - random.nextInt(2)) * size }
            val kind = Kind.entries.random(random)
            val axis = chart(numbers, kind = kind).toAxis()
            val told = "$kind $numbers ${axis.lines}"
            assertTrue(axis.lines.size in 3..4, told)
            assertEquals(axis.lines.size, axis.lines.distinctBy { it.words }.size, told)
            assertEquals(1f, axis.lines.last().height, told)
            assertTrue(axis.lines.all { it.height in 0f..1f }, told)
            assertTrue(numbers.all { axis.heightOf(it) in -1e-6f..1.000001f }, told)
        }
    }

    @Test
    fun `numbers in words`() {
        val words =
            mapOf(
                0.0 to "0",
                -0.0 to "0",
                1007.0 to "1007",
                -2024.5 to "-2024.5",
                48_210.0 to "48,210",
                -1_234_567.891 to "-1,234,567.89",
                1.005 to "1.01",
                0.1 + 0.2 to "0.3",
                0.001234 to "0.00123",
                -0.99999 to "-1",
                1.5e-7 to "1.5e-7",
                -3e20 to "-3e20",
                99.999 to "100",
            )
        for ((number, said) in words) assertEquals(said, numberWords(number))
        assertEquals("1.9 s", withUnit("1.9", "s"))
        assertEquals("12%", withUnit("12", "%"))
        assertEquals("12", withUnit("12", null))
    }

    @Test
    fun `the table has a row for each place`() {
        val chart = chart(listOf(1.9, null), listOf(1.0, 2.0)).copy(unit = "s")

        fun row(vararg cells: String) = cells.map { listOf(Span(it)) }
        assertEquals(
            Block.Table(row("Build", "S0 (s)", "S1 (s)"), listOf(row("0", "1.9", "1"), row("1", "—", "2"))),
            chart.toTable(),
        )
    }
}
