package build.zeros.composer.field

import androidx.compose.foundation.text.input.OutputTransformation
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextGeometricTransform
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import build.zeros.composer.R
import build.zeros.composer.WrittenWords
import build.zeros.core.composer.Pill
import build.zeros.core.composer.Words
import build.zeros.core.composer.cutInTheMiddle
import build.zeros.core.composer.label
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType

/** A pill as it stands in the field. */
internal data class PlacedPill(
    /** Of its character in the words. */
    val index: Int,
    val pill: Pill,
    val place: Rect,
    /** In a line from right to left, where it begins at the right. */
    val isTurned: Boolean,
)

/**
 * Writes the name of each pill in the place of its one character, with room for its edge and its sign, and draws these
 * behind the name. So the field itself breaks the lines, moves the cursor and selects, and a pill stays one character.
 */
@Stable
internal class Pills(
    private val words: WrittenWords,
    private val density: Density,
    private val measurer: TextMeasurer,
    private val signs: PillSigns,
) : OutputTransformation {
    /** As wide as a line of the field, in pixels. */
    var lineWidth: Float by mutableFloatStateOf(Float.MAX_VALUE)
    var layout: (() -> TextLayoutResult?)? by mutableStateOf(null)

    /** The one with its menu open. */
    var held: Int? by mutableStateOf(null)

    private val small = SpanStyle(fontSize = NAME.fontSize)

    /** Of one drawn very wide, because Android rounds the others to whole pixels. */
    private val spaceWidth =
        measurer
            .measure(AnnotatedString(SPACE, SpanStyle(textGeometricTransform = TextGeometricTransform(MANY))), NAME)
            .getLineRight(0) / MANY

    override fun TextFieldBuffer.transformOutput() {
        val breaks = ArrayDeque(asCharSequence().longWordEnds())
        var index = 0
        // In the words themselves.
        var place = 0
        while (index < length) {
            if (breaks.firstOrNull() == place) {
                breaks.removeFirst()
                replace(index, index, LONG)
                index += LONG.length
            }
            place++
            val mark = charAt(index)
            val pill = words.pills[mark]
            if (pill == null) {
                index++
                continue
            }
            val sign = signs.of(pill)
            val shown = START + mark.hidden + pill.name(sign) + END
            replace(index, index + 1, shown)
            val end = index + shown.length
            addStyle(small, index, end)
            addStyle(room(with(density) { sign.startRoom.toPx() }), index + 1, index + 2)
            addStyle(room(with(density) { END_ROOM.toPx() }), end - 2, end - 1)
            index = end
        }
    }

    /** Drawn as wide as asked, a space moves the letters behind it away and nothing else. */
    private fun room(width: Float) = SpanStyle(textGeometricTransform = TextGeometricTransform(width / spaceWidth))

    /** A long name leaves room for the words around it, and never breaks. */
    private fun Pill.name(sign: Sign): String {
        val room = with(density) { (sign.startRoom + END_ROOM).toPx() }
        val most = with(density) { MOST_WIDTH.toPx() }
        return label
            .cutInTheMiddle { room + measurer.measure(it, NAME, maxLines = 1).size.width <= minOf(lineWidth, most) }
            .map { if (it.isLetterOrDigit()) "$it" else "$GLUE${if (it == ' ') SPACE else it}$GLUE" }
            .joinToString("")
    }

    /** Where they are now. Empty for the moment in which the lines are not known. */
    fun placed(): List<PlacedPill> {
        val layout = layout?.invoke() ?: return emptyList()
        return written(layout).map {
            PlacedPill(
                it.index,
                words.pills.getValue(words.field.text[it.index]),
                layout.place(it.start + 1, it.end - 2),
                layout.getBoundingBox(it.start + 1).left > layout.getBoundingBox(it.end - 2).left,
            )
        }
    }

    /** A pill in the words, and from where to where the field shows its name. */
    private class Written(
        val index: Int,
        val start: Int,
        val end: Int,
    )

    private fun written(layout: TextLayoutResult): List<Written> {
        val ends =
            layout.layoutInput.text.spanStyles
                .filter { it.item.textGeometricTransform != null }
                .sortedBy { it.start }
                .chunked(2)
        val text = words.field.text
        val marks = text.indices.filter { text[it] in words.pills }
        if (ends.size != marks.size || ends.any { it.size < 2 }) return emptyList()
        return marks.zip(ends) { index, (start, end) -> Written(index, start.start - 1, end.end + 1) }
    }

    private fun TextLayoutResult.place(
        start: Int,
        end: Int,
    ): Rect {
        val line = getLineForOffset(start)
        val height = with(density) { HEIGHT.toPx() }
        val top = (getLineTop(line) + getLineBottom(line) - height) / 2 - with(density) { 1.dp.toPx() }
        val gap = with(density) { MARGIN.toPx() }
        val ends = listOf(getBoundingBox(start), getBoundingBox(end))
        return Rect(ends.minOf { it.left } + gap, top, ends.maxOf { it.right } - gap, top + height)
    }

    fun draw(scope: DrawScope) {
        val selected = words.field.selection
        if (!selected.collapsed) scope.select(selected)
        for (pill in placed()) {
            val isSelected = pill.index == held || pill.index in selected.min until selected.max
            scope.ground(pill.place, isSelected)
            signs.of(pill.pill).draw(scope, pill)
        }
    }

    /** The field would draw this over the pills. A single pill that is selected shows it itself. */
    private fun DrawScope.select(selected: TextRange) {
        val layout = layout?.invoke() ?: return
        val pills = written(layout)
        if (selected.length == 1 && pills.any { it.index == selected.min }) return

        val breaks = words.field.text.longWordEnds()

        fun shown(index: Int): Int {
            val before = pills.lastOrNull { it.index < index }
            val start = before?.let { it.index + 1 } ?: 0
            return (before?.end ?: 0) + index - start + LONG.length * breaks.count { it in start until index }
        }
        val end = shown(selected.max)
        if (end > layout.layoutInput.text.length) return
        drawPath(layout.getPathForRange(shown(selected.min), end), SELECTED)
    }

    private fun DrawScope.ground(
        place: Rect,
        isSelected: Boolean,
    ) {
        val line = 1.dp.toPx()
        drawRoundRect(
            if (isSelected) ZerosColors.bg4 else ZerosColors.border2,
            place.topLeft,
            place.size,
            CornerRadius(CORNER.toPx()),
        )
        drawRoundRect(
            if (isSelected) ZerosColors.fg3 else ZerosColors.bg4,
            place.topLeft + Offset(line / 2, line / 2),
            Size(place.width - line, place.height - line),
            CornerRadius(CORNER.toPx() - line / 2),
            Stroke(line),
        )
    }

    companion object {
        private val NAME: TextStyle = ZerosType.body.copy(fontSize = 14.5.sp)
        private const val SPACE = "\u00A0"
        private const val MANY = 100f

        /** Nothing breaks around it. */
        private const val GLUE = "\u2060"

        /** A line may break around a pill. */
        private const val BREAK = "\u200B"
        private const val START = BREAK + SPACE
        private const val END = SPACE + BREAK

        /** A hair space, where the line can break. The letter without any width behind it says that nobody wrote it. */
        private const val LONG = "\u200A\u2061"

        private val HEIGHT = 20.dp

        /** It grows with the letters. */
        private val MOST_WIDTH = 220.sp
        private val CORNER = 6.dp
        private val SELECTED = ZerosColors.fg1.copy(alpha = .24f)
        val MARGIN = 1.dp

        /** The edge and the room before it, with the margin outside. */
        private val END_ROOM = 7.dp

        /**
         * Android copies what the field shows, not the words behind it. So each name says in letters without any width
         * which pill it is.
         */
        private val HIDDEN = '\u2061'..'\u2064'
        private val Char.hidden: String
            get() {
                val number = (code - Words.Marks.first.code).toString(HIDDEN.count())
                return number.map { HIDDEN.first + it.digitToInt() }.joinToString("")
            }

        private val shownPill = Regex("$START([\u2061-\u2064]+)[^$BREAK]*$BREAK")

        /** The words behind something the field showed. */
        fun marked(shown: String): String =
            shown.replace(LONG, "").replace(shownPill) { found ->
                val digits = found.groupValues[1].map { (it - HIDDEN.first).digitToChar() }.joinToString("")
                "${Words.Marks.first + digits.toInt(HIDDEN.count())}"
            }
    }
}

/** What stands before the name of a pill. */
internal class Sign(
    private val icon: Painter?,
    private val kind: FileKind?,
    private val letter: TextLayoutResult?,
) {
    private val side = if (kind == null) 13.dp else 14.dp

    /** The margin, the edge, the room before the sign, the sign and the gap behind it. */
    val startRoom = Pills.MARGIN + 6.dp + side + 3.dp

    fun draw(
        scope: DrawScope,
        pill: PlacedPill,
    ) = with(scope) {
        val size = side.toPx()
        val edge = 6.dp.toPx()
        val start = if (pill.isTurned) pill.place.right - edge - size else pill.place.left + edge
        val place = Offset(start, pill.place.center.y - size / 2)
        translate(place.x, place.y) {
            if (kind != null && letter != null) {
                drawRoundRect(kind.ground, size = Size(size, size), cornerRadius = CornerRadius(4.dp.toPx()))
                drawText(letter, topLeft = Offset((size - letter.size.width) / 2, (size - letter.size.height) / 2))
            } else if (icon != null) {
                with(icon) { draw(Size(size, size), colorFilter = ColorFilter.tint(ZerosColors.fg2)) }
            }
        }
    }
}

@Stable
internal class PillSigns(
    private val measurer: TextMeasurer,
    private val style: TextStyle,
    private val file: Painter,
    private val folder: Painter,
    private val skill: Painter,
    private val command: Painter,
    private val pullRequest: Painter,
) {
    private val kinds = mutableMapOf<FileKind, Sign>()

    fun of(pill: Pill): Sign =
        when (pill) {
            is Pill.File -> FileKind.of(pill.path)?.let(::sign) ?: Sign(file, null, null)
            is Pill.Folder -> Sign(folder, null, null)
            is Pill.Skill -> Sign(skill, null, null)
            is Pill.Command -> Sign(command, null, null)
            is Pill.PullRequest -> Sign(pullRequest, null, null)
        }

    private fun sign(kind: FileKind) =
        kinds.getOrPut(kind) { Sign(null, kind, measurer.measure(kind.short, style.copy(color = kind.color))) }
}

@Composable
internal fun rememberPills(words: WrittenWords): Pills {
    val density = LocalDensity.current
    val measurer = rememberTextMeasurer()
    val signs = rememberSigns(measurer)
    return remember(words, density, measurer, signs) { Pills(words, density, measurer, signs) }
}

@Composable
internal fun rememberSigns(measurer: TextMeasurer): PillSigns {
    val style = signStyle(9.dp)
    val file = painterResource(R.drawable.ic_composer_file)
    val folder = painterResource(R.drawable.ic_composer_folder)
    val skill = painterResource(R.drawable.ic_composer_book)
    val command = painterResource(R.drawable.ic_composer_command)
    val pullRequest = painterResource(R.drawable.ic_composer_pull_request)
    // Compose forgets its icons when Android frees memory and then makes new ones. New signs would be new pills, which start
    // the text field's connection to the keyboard again, and a letter that is on its way then gets lost.
    return remember(measurer, style) {
        PillSigns(measurer, style, file, folder, skill, command, pullRequest)
    }
}
