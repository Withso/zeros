package build.zeros.android.session.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LocalRippleConfiguration
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PixelMap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.DeviceConfigurationOverride
import androidx.compose.ui.test.FontScale
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import build.zeros.android.Screenshots
import build.zeros.android.useAppWindow
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Block.Chart.Kind
import build.zeros.core.markdown.Block.Chart.Series
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosTheme
import build.zeros.session.chat.AnswerActions
import build.zeros.session.chat.AnswerText
import build.zeros.session.chat.Pictures
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Charts that an agent shows, one by one. */
@RunWith(AndroidJUnit4::class)
class ChartTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val opened = mutableListOf<Block>()

    @OptIn(ExperimentalMaterial3Api::class)
    private fun show(content: @Composable () -> Unit) {
        compose.useAppWindow()
        compose.setContent {
            // What a tap leaves behind goes by the phone's own clock, which no test can wait for.
            ZerosTheme { CompositionLocalProvider(LocalRippleConfiguration provides null, content) }
        }
    }

    /** Charts alone, one below the other. */
    private fun show(
        vararg charts: Block.Chart,
        fontScale: Float = 1f,
    ) = show {
        DeviceConfigurationOverride(DeviceConfigurationOverride.FontScale(fontScale)) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
                Arrangement.spacedBy(14.dp),
            ) {
                for (chart in charts) AnswerText(listOf(chart), AnswerActions({}, opened::add, {}, NO_PICTURES))
            }
        }
    }

    private fun box(words: String) = compose.onNodeWithContentDescription(words, substring = true)

    private fun save(name: String) {
        compose.waitForIdle()
        Screenshots.save(compose.onRoot().captureToImage().asAndroidBitmap(), "session-$name")
    }

    @Test
    fun aScreenReaderHearsWhatItIsAbout() {
        show(START.copy(unit = "s"), TEAMS, TEAMS.copy(title = "One", series = TEAMS.series.take(1), unit = "%"))
        box("Start time, in seconds. Chart, 1.9 s at 998, 0.8 s at 1007").assertExists()
        box("Releases. Chart of Web, API, lowest 12, highest 48").assertExists()
        val one = box("One. Chart, lowest 24%, highest 48%")
        assertEquals("Show the numbers", one.fetchSemanticsNode().config[SemanticsActions.OnClick].label)
        one.performSemanticsAction(SemanticsActions.OnClick)
        assertEquals("One", (opened.single() as Block.Chart).title)
    }

    @Test
    fun oneLineEndsWithADotAndAMissingNumberIsAGap() {
        show(chart("Gap", Kind.Line, listOf(1.0, 1.0, null, 1.0, 1.0)))
        val picture = box("Gap").captureToImage().toPixelMap()
        val line = picture.rowOf(ZerosColors.fg1, column = picture.width / 5)
        val isWhite = { x: Float -> picture[(picture.width * x).toInt(), line] == ZerosColors.fg1 }
        assertEquals(listOf(true, false, true), listOf(isWhite(.3f), isWhite(.52f), isWhite(.8f)))
        // The dot is higher than the line.
        val end = (picture.width - 1 downTo 0).first { picture[it, line] == ZerosColors.fg1 } - 6
        assertEquals(ZerosColors.fg1, picture[end, line - 5])
        assertTrue(picture[picture.width * 4 / 5, line - 5] != ZerosColors.fg1)
    }

    @Test
    fun severalSeriesHaveTheirOwnColors() {
        show(TEAMS, TEAMS.copy(title = "Stack", kind = Kind.Stacked), TEAMS.copy(title = "Lines", kind = Kind.Line))
        for (title in listOf("Releases", "Stack", "Lines")) {
            val colors = box("$title.").colors()
            assertTrue(title, colors.containsAll(COLORS))
        }
    }

    @Test
    fun everyKindOfChart() {
        show(*EVERY_KIND)
        save("chart-kinds")
        for (chart in EVERY_KIND) box("${chart.title}.").assertExists()
    }

    @Test
    fun everyKindOfChartWithLargeText() {
        show(*EVERY_KIND, fontScale = 2f)
        save("chart-kinds-large")
        for (chart in EVERY_KIND) box("${chart.title}.").assertHeightIsAtLeast(180.dp)
    }

    @Test
    fun oddNumbersAreDrawnToo() {
        val many = List(2_000) { if (it % 7 == 0) null else (it * 37 % 101) - 50.0 }
        show(
            chart("Empty", Kind.Line, emptyList()),
            chart("Nothing", Kind.Bar, listOf(null, null)),
            chart("One", Kind.Line, listOf(3.0)),
            chart("Lone", Kind.Area, listOf(null, 4.0, null, 2.0, null)),
            chart("Zero", Kind.Stacked, listOf(0.0, 0.0)),
            chart("Tiny", Kind.Line, listOf(1e-9, 3e-9)),
            chart("Large", Kind.Bar, listOf(-1e18, 4e18)),
            *Kind.entries.map { chart("Many $it", it, *Array(8) { many }) }.toTypedArray(),
        )
        save("chart-odd")
        // It has no number that could be said.
        compose.onNodeWithContentDescription("Nothing").assertExists()
        box("Many Stacked").assertExists()
    }

    private fun SemanticsNodeInteraction.colors(): Set<Color> {
        val picture = captureToImage().toPixelMap()
        return buildSet { for (x in 0 until picture.width) for (y in 0 until picture.height) add(picture[x, y]) }
    }

    /** The middle of the lowest thing of this color. */
    private fun PixelMap.rowOf(
        color: Color,
        column: Int,
    ): Int {
        val rows = (0 until height).filter { this[column, it] == color }
        return rows.last() - 1
    }

    internal companion object {
        private val NO_PICTURES = Pictures { _, _ -> null }
        private val COLORS = setOf(ZerosColors.accent, ZerosColors.orangeText)

        private fun chart(
            title: String,
            kind: Kind,
            vararg numbers: List<Double?>,
        ) = Block.Chart(
            title = title,
            unit = null,
            kind = kind,
            axis = "Place",
            labels = numbers.first().indices.map { "Place $it" },
            series = numbers.mapIndexed { index, series -> Series("Series $index", series) },
        )

        /** Of the approved frame. */
        val START =
            Block.Chart(
                title = "Start time, in seconds",
                unit = null,
                kind = Kind.Line,
                axis = "Build",
                labels = (998..1007).map { "$it" },
                series = listOf(Series("Seconds", listOf(1.9, 1.82, 1.87, 1.6, 1.52, 1.3, 1.2, 0.95, 0.85, 0.8))),
            )

        private val TEAMS =
            Block.Chart(
                title = "Releases",
                unit = null,
                kind = Kind.Bar,
                axis = "Month",
                labels = listOf("Jan", "Feb", "Mar", "Apr"),
                series =
                    listOf(
                        Series("Web", listOf(24.0, 35.0, 29.0, 48.0)),
                        Series("API", listOf(12.0, 18.0, null, 31.0)),
                    ),
            )

        private val EVERY_KIND =
            arrayOf(
                TEAMS,
                TEAMS.copy(title = "Together", kind = Kind.Stacked, unit = "releases"),
                chart("Latency", Kind.Area, listOf(120.0, 180.0, 90.0, null, 60.0, 75.0)).copy(unit = "ms"),
                chart(
                    "Three services over the last days",
                    Kind.Line,
                    listOf(12_000.0, 15_500.0, 14_000.0, 21_000.0),
                    listOf(9_000.0, null, 11_000.0, 12_500.0),
                    listOf(3_000.0, 4_000.0, 4_200.0, 2_100.0),
                ),
                chart("Cash", Kind.Bar, listOf(100.0, -30.0, 45.0, -60.0)).copy(
                    labels = listOf("Start", "Office costs", "Subscriptions", "Taxes for the year"),
                ),
                chart("Long names", Kind.Bar, List(7) { it + 1.0 }).copy(
                    labels = List(7) { "A name that has no room below its bar, number $it" },
                ),
            )
    }
}
