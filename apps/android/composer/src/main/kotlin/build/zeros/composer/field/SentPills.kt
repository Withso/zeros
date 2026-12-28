package build.zeros.composer.field

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.core.composer.label
import build.zeros.core.turns.NamedPart
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType

/** The same signs as in the field, with the name taking one unbreakable place in the sentence. */
@Composable
public fun sentPills(
    names: List<NamedPart>,
    room: Dp,
    lineHeight: TextUnit,
): Map<String, InlineTextContent> {
    val density = LocalDensity.current
    val measurer = rememberTextMeasurer()
    val signs = rememberSigns(measurer)
    val style = ZerosType.body.copy(fontSize = 14.5.sp, lineHeight = 18.sp)
    return remember(names, room, signs, density, style, lineHeight) {
        names.associate { part ->
            val label = part.pill.label
            val sign = signs.of(part.pill)
            val placeholder =
                with(density) {
                    val measured = measurer.measure(label, style, maxLines = 1, softWrap = false).size
                    val width = measured.width.toDp()
                    val height = maxOf(measured.height.toFloat(), lineHeight.toPx())
                    val full = (width + sign.startRoom + 8.dp).coerceAtMost(minOf(220.dp, room))
                    Placeholder(
                        full.toSp(),
                        height.toSp(),
                        PlaceholderVerticalAlign.TextCenter,
                    )
                }
            part.start.toString() to
                InlineTextContent(placeholder) {
                    val corner = RoundedCornerShape(6.dp)
                    Box(
                        Modifier
                            .fillMaxSize()
                            .clearAndSetSemantics {}
                            .background(ZerosColors.border2, corner)
                            .border(1.dp, ZerosColors.bg4, corner)
                            .drawBehind {
                                val placed =
                                    PlacedPill(
                                        part.start,
                                        part.pill,
                                        Rect(Offset.Zero, size),
                                        layoutDirection == LayoutDirection.Rtl,
                                    )
                                sign.draw(this, placed)
                            }.padding(start = sign.startRoom, end = 6.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        Text(
                            label,
                            color = ZerosColors.fg1,
                            maxLines = 1,
                            overflow = TextOverflow.MiddleEllipsis,
                            style = style,
                        )
                    }
                }
        }
    }
}
