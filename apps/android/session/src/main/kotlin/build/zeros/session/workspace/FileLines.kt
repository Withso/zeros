package build.zeros.session.workspace

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.rememberScrollableState
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.ScrollAxisRange
import androidx.compose.ui.semantics.horizontalScrollAxisRange
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextMotion
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import build.zeros.core.changes.FileContent
import build.zeros.core.changes.FileRow
import build.zeros.core.changes.LineKind
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.session.R
import kotlin.math.roundToInt

/** How large lines of code are. Two fingers change it for every file, also for the ones that are opened later. */
public class FileTextSize internal constructor(
    scale: Float,
) {
    public constructor() : this(scale = 1f)

    public var scale: Float by mutableFloatStateOf(scale)
        private set

    /** Returns by how much it really changed. */
    internal fun change(by: Float): Float {
        val before = scale
        scale = (before * by).coerceIn(LEAST, MOST)
        return scale / before
    }

    internal companion object {
        const val LEAST = .6f
        const val MOST = 3f
        val Saver: Saver<FileTextSize, Float> = Saver(save = { it.scale }, restore = ::FileTextSize)
    }
}

/** How far the lines are moved to the side, which is the same for all of them. */
private class Sideways {
    private var longest by mutableFloatStateOf(0f)
    private var width by mutableIntStateOf(0)

    var place by mutableFloatStateOf(0f)
        private set

    /** How much of the longest line doesn't fit. */
    val end: Float get() = (longest - width).coerceAtLeast(0f)

    /** The [longest] line, or the [width] that there is for it, is another one now. */
    fun measured(
        longest: Float = this.longest,
        width: Int = this.width,
    ) {
        this.longest = longest
        this.width = width
        place = place.coerceAtMost(end)
    }

    /** Moves with a finger and returns how far. */
    fun move(finger: Float): Float {
        val before = place
        place = (before - finger).coerceIn(0f, end)
        return before - place
    }

    /** What is at [middle] is [grown] times as large, and has moved with the fingers by [pan]. */
    fun pinch(
        middle: Float,
        grown: Float,
        pan: Float,
    ) {
        // The lines are only measured again when they are drawn.
        longest *= grown
        place = ((place + middle) * grown - middle - pan).coerceIn(0f, end)
    }
}

/** Lines with their numbers. A finger moves all of them to the side together, and two change their size. */
@Composable
internal fun FileLines(
    content: FileContent.Lines,
    /** What the file was called before it moved. */
    oldPath: String?,
    textSize: FileTextSize,
    modifier: Modifier = Modifier,
) {
    val list = rememberLazyListState()
    val sideways = remember { Sideways() }
    val digits = remember(content) { content.digits }
    val scale = textSize.scale
    val style =
        remember(scale) {
            ZerosType.code.run {
                copy(
                    fontSize = fontSize * scale,
                    lineHeight = lineHeight * scale,
                    // Every letter as it is typed. The typeface would draw "==" and "->" as one sign.
                    fontFeatureSettings = "'liga' 0, 'calt' 0",
                    // Else the width of a letter jumps from pixel to pixel while two fingers change the size.
                    textMotion = TextMotion.Animated,
                    // Code runs from left to right in every language.
                    textDirection = TextDirection.Ltr,
                )
            }
        }
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val letters = digits + BESIDE_NUMBER + content.columns
    val longest =
        remember(style, density, letters) {
            val letter = measurer.measure("0".repeat(SAMPLE), style, softWrap = false).size.width / SAMPLE.toFloat()
            letter * letters + with(density) { (EDGE * 2).toPx() }
        }
    // Large sizes grow less than small ones when a person makes all text larger, but a line always fits its letters.
    val height = with(density) { style.fontSize.toPx() } * (style.lineHeight.value / style.fontSize.value)
    SideEffect { sideways.measured(longest = longest) }
    CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
        LazyColumn(
            modifier
                .fillMaxSize()
                .clipToBounds()
                .onSizeChanged { sideways.measured(width = it.width) }
                .pinch(textSize, sideways, list)
                .scrollable(rememberScrollableState(sideways::move), Orientation.Horizontal)
                .semantics { horizontalScrollAxisRange = ScrollAxisRange({ sideways.place }, { sideways.end }) },
            list,
            PaddingValues(bottom = 8.dp),
        ) {
            val rows = content.rows
            if (oldPath != null) {
                item { QuietRow(stringResource(R.string.workspace_file_renamed, oldPath.withShortWords())) }
            }
            items(rows.size, contentType = { rows[it] is FileRow.Gap }) { index ->
                val row = rows[index]
                if (row is FileRow.Gap) {
                    val gap =
                        if (row.lines == 0) {
                            "…"
                        } else {
                            pluralStringResource(
                                R.plurals.workspace_file_gap,
                                row.lines,
                                row.lines,
                            )
                        }
                    QuietRow(gap)
                } else {
                    LineRow(
                        row = row,
                        digits = digits,
                        style = style,
                        sideways = sideways,
                        modifier =
                            Modifier
                                .padding(
                                    top = if (rows.getOrNull(index - 1).isLine) 0.dp else BLOCK,
                                    bottom = if (rows.getOrNull(index + 1).isLine) 0.dp else BLOCK,
                                ).lineHeight(index, height),
                    )
                }
            }
            if (content.isCut) item { QuietRow(stringResource(R.string.workspace_file_cut)) }
        }
    }
}

private val FileRow?.isLine: Boolean get() = this != null && this !is FileRow.Gap

private val FileContent.Lines.digits: Int
    get() =
        rows
            .maxOf { (it as? FileRow.Line)?.number ?: 0 }
            .toString()
            .length
            .coerceAtLeast(LEAST_DIGITS)

/** Stands still while the lines move to the side. */
@Composable
private fun QuietRow(text: String) {
    Box(
        Modifier
            .fillMaxWidth()
            .background(ZerosColors.bg3)
            .heightIn(min = 36.dp)
            .padding(horizontal = EDGE, vertical = 4.dp),
        Alignment.Center,
    ) { Text(text, color = ZerosColors.fg3, textAlign = TextAlign.Center, style = ZerosType.note) }
}

@Composable
private fun LineRow(
    row: FileRow,
    digits: Int,
    style: TextStyle,
    sideways: Sideways,
    modifier: Modifier = Modifier,
) {
    val kind = (row as? FileRow.Line)?.kind ?: LineKind.Same
    val spoken =
        when (kind) {
            LineKind.Same -> null
            LineKind.Added -> stringResource(R.string.workspace_file_line_added)
            LineKind.Removed -> stringResource(R.string.workspace_file_line_removed)
        }
    val noLineEnd = stringResource(R.string.workspace_file_no_line_end)
    val pieces = remember(row, digits, noLineEnd) { row.pieces(digits, noLineEnd) }
    Box(
        modifier
            .fillMaxWidth()
            .background(kind.ground)
            .semantics(mergeDescendants = true) { if (spoken != null) stateDescription = spoken },
    ) {
        Row(
            Modifier
                .offset { IntOffset(-sideways.place.roundToInt(), 0) }
                .wrapContentSize(Alignment.CenterStart, unbounded = true)
                .padding(horizontal = EDGE),
        ) {
            for (piece in pieces) {
                Text(
                    piece,
                    color = if (kind == LineKind.Same) ZerosColors.fg2 else ZerosColors.fg1,
                    softWrap = false,
                    maxLines = 1,
                    style = style,
                )
            }
        }
    }
}

private val LineKind.ground: Color
    get() =
        when (this) {
            LineKind.Same -> Color.Transparent
            LineKind.Added -> ZerosColors.diffAdditionBg
            LineKind.Removed -> ZerosColors.diffDeletionBg
        }

/** " 59 − text". A very long line comes in several pieces, because one text can only be so wide. */
private fun FileRow.pieces(
    digits: Int,
    noLineEnd: String,
): List<AnnotatedString> {
    if (this !is FileRow.Line) {
        val words = " ".repeat(digits + BESIDE_NUMBER) + noLineEnd
        return listOf(AnnotatedString(words, SpanStyle(ZerosColors.fg3)))
    }
    val first =
        buildAnnotatedString {
            val label = if (number == 0) "" else number.toString()
            withStyle(SpanStyle(ZerosColors.fg3)) { append(label.padStart(digits)) }
            append(' ')
            when (kind) {
                LineKind.Same -> append(' ')
                LineKind.Added -> withStyle(SpanStyle(ZerosColors.greenText)) { append('+') }
                LineKind.Removed -> withStyle(SpanStyle(ZerosColors.redText)) { append('−') }
            }
            append(' ')
            append(text, 0, text.pieceEnd(0))
        }
    return buildList {
        add(first)
        var start = text.pieceEnd(0)
        while (start < text.length) {
            val end = text.pieceEnd(start)
            add(AnnotatedString(text.substring(start, end)))
            start = end
        }
    }
}

private fun String.pieceEnd(start: Int): Int {
    val end = start + PIECE
    if (end >= length) return length
    // Never through the middle of one letter.
    return if (this[end - 1].isHighSurrogate()) end - 1 else end
}

/** Whole pixels, spread so that many lines together are as high as they should be. */
private fun Modifier.lineHeight(
    index: Int,
    height: Float,
): Modifier =
    layout { measurable, constraints ->
        val pixels = ((index + 1) * height).roundToInt() - (index * height).roundToInt()
        val placeable = measurable.measure(constraints.copy(minHeight = pixels, maxHeight = pixels))
        layout(placeable.width, pixels) { placeable.place(0, 0) }
    }

/** Whatever lies between the two fingers stays between them. */
private fun Modifier.pinch(
    textSize: FileTextSize,
    sideways: Sideways,
    list: LazyListState,
): Modifier =
    pointerInput(textSize, sideways, list) {
        awaitPointerEventScope {
            while (true) {
                // Before the list sees it, which would take the first finger for scrolling.
                val event = awaitPointerEvent(PointerEventPass.Initial)
                if (event.changes.count { it.pressed } < 2) continue
                val middle = event.calculateCentroid(useCurrent = false)
                if (middle.isSpecified) {
                    val pan: Offset = event.calculatePan()
                    val grown = textSize.change(event.calculateZoom())
                    sideways.pinch(middle.x, grown, pan.x)
                    list.dispatchRawDelta(middle.y * (1 - 1 / grown) - pan.y)
                }
                event.changes.forEach { it.consume() }
            }
        }
    }

private val EDGE = 12.dp

/** Above and below lines that belong together. */
private val BLOCK = 6.dp
private const val LEAST_DIGITS = 3

/** The sign of a changed line with a space on each side. */
private const val BESIDE_NUMBER = 3
private const val PIECE = 500
private const val SAMPLE = 50
