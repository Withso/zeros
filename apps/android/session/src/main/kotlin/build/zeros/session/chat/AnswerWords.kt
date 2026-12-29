package build.zeros.session.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.design.ZerosColors
import build.zeros.design.ZerosType
import build.zeros.design.withShortWords
import build.zeros.design.withoutHairSpaces
import build.zeros.session.R

/** Words of an answer, with their links, code on its ground, and files as small signs. */
@Composable
internal fun AnswerWords(
    spans: List<Span>,
    style: TextStyle,
    color: Color,
    onOpen: (Target) -> Unit,
    modifier: Modifier = Modifier,
    maxLines: Int = Int.MAX_VALUE,
) {
    val open by rememberUpdatedState(onOpen)
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    // Only a sign has to know how long a line can be.
    if (spans.none { it.target is Target.File }) {
        val words = remember(spans, density, measurer) { words(spans, 0.dp, density, measurer) { open(it) } }
        Words(words, style, color, modifier, maxLines)
    } else {
        BoxWithConstraints(modifier) {
            val words =
                remember(spans, density, measurer, maxWidth) {
                    words(spans, maxWidth, density, measurer) { open(it) }
                }
            Words(words, style, color, Modifier, maxLines)
        }
    }
}

@Composable
private fun Words(
    words: Words,
    style: TextStyle,
    color: Color,
    modifier: Modifier,
    maxLines: Int,
) {
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val ground = if (words.code.isEmpty()) Modifier else Modifier.drawBehind { layout?.let { drawGrounds(it, words) } }
    Text(
        words.text,
        modifier.then(ground),
        color,
        inlineContent = words.places,
        maxLines = maxLines,
        overflow = if (maxLines == Int.MAX_VALUE) TextOverflow.Clip else TextOverflow.Ellipsis,
        onTextLayout = { layout = it },
        style = style,
    )
}

/** Words ready to be drawn. */
internal class Words(
    val text: AnnotatedString,
    /** What stands between the letters: the signs, and the small gaps at both ends of code. */
    val places: Map<String, InlineTextContent>,
    val placeholders: List<AnnotatedString.Range<Placeholder>>,
    /** Where code stands, with its gaps. */
    val code: List<TextRange>,
)

internal fun words(
    spans: List<Span>,
    /** How wide a sign can be at most. */
    room: Dp,
    density: Density,
    measurer: TextMeasurer,
    onOpen: (Target) -> Unit,
): Words {
    val places = mutableMapOf<String, InlineTextContent>()
    val placeholders = mutableListOf<AnnotatedString.Range<Placeholder>>()
    val code = mutableListOf<TextRange>()
    val text =
        buildAnnotatedString {
            fun place(
                id: String,
                words: String,
                content: () -> InlineTextContent,
            ) {
                val placeholder = places.getOrPut(id, content).placeholder
                placeholders += AnnotatedString.Range(placeholder, length, length + words.length)
                appendInlineContent(id, words)
            }

            fun gap() = place(JOIN, JOIN) { InlineTextContent(gap(density)) {} }

            var target: Target? = null
            for (span in spans.withShortWords()) {
                if (span.text.isEmpty()) continue
                // Words with different looks can be one link.
                if (span.target != target) {
                    if (target != null) pop()
                    span.target?.let { pushLink(link(it, onOpen)) }
                    target = span.target
                }
                when {
                    target is Target.File -> {
                        place("${span.text} $room", span.text) { sign(span.text, room, density, measurer) }
                    }

                    span.isCode && target == null -> {
                        val start = length
                        gap()
                        withStyle(span.look.merge(CODE)) { append("$JOIN${span.text}$JOIN") }
                        gap()
                        code += TextRange(start, length)
                    }

                    else -> {
                        withStyle(span.look) { append(span.text) }
                    }
                }
            }
            if (target != null) pop()
        }
    return Words(text, places, placeholders, code)
}

/** The same as one text would get, because a word can go through many spans. */
private fun List<Span>.withShortWords(): List<Span> {
    val whole = joinToString("") { it.text }
    val short = whole.withShortWords()
    if (short.length == whole.length) return this
    var end = 0
    return map { span ->
        val start = end
        for (letter in span.text) end = short.indexOf(letter, end) + 1
        span.copy(text = short.substring(start, end))
    }
}

internal fun link(
    target: Target,
    onOpen: (Target) -> Unit,
): LinkAnnotation {
    val styles = TextLinkStyles(SpanStyle(ZerosColors.accentText)).takeIf { target is Target.Web }
    return LinkAnnotation.Clickable("", styles) { onOpen(target) }
}

private val Span.look: SpanStyle
    get() =
        SpanStyle(
            fontWeight = if (isStrong) FontWeight.Medium else null,
            fontStyle = if (isSlanted) FontStyle.Italic else null,
            textDecoration = if (isStruck) TextDecoration.LineThrough else null,
        )

private fun gap(density: Density) =
    with(density) { Placeholder(5.dp.toSp(), 1.sp, PlaceholderVerticalAlign.AboveBaseline) }

/** A name on a ground of its own. It stays in one piece, and one that is longer than a line gets more lines. */
private fun sign(
    name: String,
    room: Dp,
    density: Density,
    measurer: TextMeasurer,
): InlineTextContent {
    val placeholder =
        with(density) {
            // The sign gets one pixel more than the words need, so that rounding never breaks a name that fits.
            val most = ((room - SIGN_EDGES).roundToPx() - 1).coerceAtLeast(1)
            val size = measurer.measure(name, SIGN, constraints = Constraints(maxWidth = most)).size
            val width = (size.width + 1).toDp() + SIGN_EDGES
            val height = (size.height.toDp() + 2.dp).coerceAtLeast(22.dp)
            Placeholder(width.toSp(), height.toSp(), PlaceholderVerticalAlign.TextCenter)
        }
    return InlineTextContent(placeholder) { words ->
        Row(
            Modifier
                .fillMaxSize()
                .background(ZerosColors.bg2, RoundedCornerShape(6.dp))
                .padding(start = 5.dp, end = 7.dp)
                // The words around it say the name already.
                .clearAndSetSemantics {},
            Arrangement.spacedBy(5.dp),
            Alignment.CenterVertically,
        ) {
            Icon(painterResource(R.drawable.ic_chat_file), null, Modifier.size(13.dp), ZerosColors.fg2)
            DisableSelection { Text(words, color = ZerosColors.fg1, style = SIGN) }
        }
    }
}

/** The ground of code, on every line that it stands on, and round only where the code begins and ends. */
private fun DrawScope.drawGrounds(
    layout: TextLayoutResult,
    words: Words,
) {
    val size =
        layout.layoutInput.style.fontSize
            .toPx() * CODE_SIZE
    val round = CornerRadius(5.dp.toPx())
    for (range in words.code) {
        // For one moment the layout can still be the one of the words before.
        if (range.end > layout.layoutInput.text.length) return
        for (line in layout.getLineForOffset(range.start)..layout.getLineForOffset(range.end - 1)) {
            val start = maxOf(range.start, layout.getLineStart(line))
            val end = minOf(range.end, layout.getLineEnd(line, visibleEnd = true))
            if (start >= end) continue
            val first = layout.getBoundingBox(start)
            val last = layout.getBoundingBox(end - 1)
            val baseline = layout.getLineBaseline(line)
            val box =
                Rect(
                    left = minOf(first.left, last.left),
                    top = baseline - size * MONO_ASCENT - 1.dp.toPx(),
                    right = maxOf(first.right, last.right),
                    bottom = baseline + size * MONO_DESCENT + 1.dp.toPx(),
                )
            val begins = if (start == range.start) round else CornerRadius.Zero
            val ends = if (end == range.end) round else CornerRadius.Zero
            val shape = RoundRect(box, begins, ends, ends, begins)
            drawPath(Path().apply { addRoundRect(shape) }, ZerosColors.bg2)
        }
    }
}

/**
 * Joins what is around it, so a line never ends between code and the gap beside it. Android looks at a gap as at a
 * picture, before and after which a line may end, whatever letter holds its place.
 */
internal const val JOIN = "\u2060"

/** Words that a person selected, without what is only there to draw them. */
internal fun String.asWritten(): String = replace(JOIN, "").withoutHairSpaces()

private const val CODE_SIZE = .9f
private val CODE =
    SpanStyle(fontFamily = ZerosType.mono, fontSize = CODE_SIZE.em, fontFeatureSettings = ZerosType.EACH_LETTER)

/** How far the letters of the typeface for code reach above and below their line, in ems. */
private const val MONO_ASCENT = 1.005f
private const val MONO_DESCENT = .295f

private val SIGN = ZerosType.small

/** What a sign needs beside its name: the edges, the icon, and the space after it. */
private val SIGN_EDGES = 30.dp
