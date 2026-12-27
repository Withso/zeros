package build.zeros.session.chat

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.numberWords
import build.zeros.core.markdown.withUnit
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R

/** A chart in a box. A tap anywhere shows its numbers. */
@Composable
internal fun ChartBox(
    chart: Block.Chart,
    onOpenWide: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val words = chart.inWords()
    Box(
        modifier
            .fillMaxWidth()
            .clip(BoxShape)
            .background(ZerosColors.bg3)
            .border(1.dp, ZerosColors.border2, BoxShape)
            .clickable(
                onClickLabel = stringResource(R.string.chat_chart_open),
                role = Role.Button,
                onClick = onOpenWide,
            ).semantics { contentDescription = words }
            .padding(start = 17.dp, top = 15.dp, end = 17.dp, bottom = 11.dp),
    ) {
        DisableSelection {
            Column(Modifier.clearAndSetSemantics {}, Arrangement.spacedBy(8.dp)) {
                if (chart.title.isNotEmpty() || chart.unit != null) Title(chart)
                Plot(chart)
                if (chart.series.size > 1) Legend(chart)
            }
        }
    }
}

@Composable
private fun Title(chart: Block.Chart) {
    val title =
        buildAnnotatedString {
            append(chart.title.withShortWords())
            chart.unit?.let { unit ->
                if (length > 0) append("  ")
                withStyle(SpanStyle(ZerosColors.fg3, fontWeight = FontWeight.Normal)) { append(unit.withShortWords()) }
            }
        }
    Text(title, color = ZerosColors.fg1, style = ZerosType.smallLabel)
}

@Composable
private fun Plot(chart: Block.Chart) {
    val measurer = rememberTextMeasurer(cacheSize = 0)
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val width = constraints.maxWidth
        val drawing =
            remember(chart, width, density, measurer) { ChartDrawing(chart, width.toFloat(), density, measurer) }
        Canvas(Modifier.fillMaxWidth().height(with(density) { drawing.height.toDp() })) {
            with(drawing) { draw() }
        }
    }
}

/** Which color is which. */
@Composable
private fun Legend(chart: Block.Chart) {
    FlowRow(
        Modifier.padding(bottom = 4.dp),
        Arrangement.spacedBy(14.dp),
        Arrangement.spacedBy(2.dp),
    ) {
        chart.series.forEachIndexed { index, series ->
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(8.dp).background(chart.color(index), CircleShape))
                Text(
                    series.name.withShortWords(),
                    color = ZerosColors.fg2,
                    overflow = TextOverflow.Ellipsis,
                    maxLines = 1,
                    style = ZerosType.note,
                )
            }
        }
    }
}

/** The title, and where the one line begins and ends or between what everything lies. */
@Composable
private fun Block.Chart.inWords(): String {
    val said = { number: Double -> withUnit(numberWords(number), unit) }
    val only = series.singleOrNull()
    val places =
        only
            ?.numbers
            ?.indices
            ?.filter { only.numbers[it] != null }
            .orEmpty()
    if (only != null && places.size > 1 && (kind == Block.Chart.Kind.Line || kind == Block.Chart.Kind.Area)) {
        val (from, to) = listOf(places.first(), places.last()).map { said(only.numbers[it] ?: 0.0) to labels[it] }
        return stringResource(R.string.chat_chart_first_last, title, from.first, from.second, to.first, to.second)
    }
    val numbers = series.flatMap { it.numbers }.filterNotNull()
    if (numbers.isEmpty()) return title
    val low = said(numbers.min())
    val high = said(numbers.max())
    return if (only == null) {
        stringResource(R.string.chat_chart_series_low_high, title, series.joinToString { it.name }, low, high)
    } else {
        stringResource(R.string.chat_chart_low_high, title, low, high)
    }
}
