package build.zeros.core.markdown

import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.node.BlockQuote
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.Heading
import org.commonmark.node.ListBlock
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.Paragraph
import org.commonmark.node.ThematicBreak
import org.commonmark.text.Characters

/**
 * What can be shown of a [text] that is still being written. The next letters could give the signs at its end another
 * meaning, so those are left out, and bold or slanted words that have begun are closed. [document] is the text as it is.
 */
internal fun readyPart(
    text: String,
    document: Node,
): String {
    val shown = text.trimEnd()
    val breaks = text.substring(shown.length).count { it == '\n' }
    // An empty line ends everything but code, and there the last line is ready too.
    if (breaks > 1) return text
    val isLineReady = breaks == 1
    val lineStart = shown.lastIndexOf('\n') + 1
    val beforeLine = text.take(lineStart)
    val block = lastBlock(document)
    val start = block.sourceSpans.firstOrNull()?.inputIndex ?: lineStart
    return when (block) {
        is FencedCodeBlock -> if (isLineReady || block.isReady(shown, start, lineStart)) text else beforeLine
        is TableBlock -> if (isLineReady || block.sourceSpans.size <= HEAD_OF_TABLE) text else beforeLine
        is ThematicBreak -> if (isLineReady) text else beforeLine
        is Heading -> if (isLineReady) text else readyWords(shown, start, isLineReady = false)
        is Paragraph, is ListItem, is BlockQuote -> readyWords(shown, start, isLineReady)
        else -> text
    }
}

/** The names of the columns and the line below them. */
private const val HEAD_OF_TABLE = 2

private fun lastBlock(document: Node): Node {
    var block = document
    while (block === document || block is ListBlock || block is ListItem || block is BlockQuote) {
        block = block.lastChild ?: break
    }
    return block
}

/** False for the first line, whose language may not be whole, and for the beginning of the last one. */
private fun FencedCodeBlock.isReady(
    text: String,
    start: Int,
    lineStart: Int,
): Boolean {
    if (closingFenceLength != null) return true
    val line = text.substring(lineStart).trim(' ', '\t', '>')
    return start < lineStart && (line.isEmpty() || line.any { it != fenceCharacter.first() })
}

private const val LONGEST_BEGINNING = 100

/** A line that could still become a heading, an item of a list, a thin line, a row of a table or only words. */
private val BEGINNING = Regex("(?:(?:[-+*>]|\\d{1,9}[.)])[ \\t]+)*(?:[-+*_=|: \\t]+|>|#{1,6}|\\d{1,9}[.)]?)?")

private fun readyWords(
    text: String,
    start: Int,
    isLineReady: Boolean,
): String {
    var shown = text
    var closing: String
    do {
        val before = shown.length
        val isLastLine = before == text.length
        val end = LooseEnd.of(shown, start)
        shown = shown.take(end.at).trimEnd()
        closing = end.closing
        val lineStart = shown.lastIndexOf('\n') + 1
        val line = shown.substring(lineStart).trimStart(' ', '\t', '>')
        val isUnfinished = end.at < before || (isLastLine && !isLineReady)
        val isOnlyBeginning = isUnfinished && line.length <= LONGEST_BEGINNING && BEGINNING.matches(line)
        if (isOnlyBeginning || isHeadOfTable(shown, start, lineStart)) {
            shown = shown.take(lineStart).trimEnd()
        }
        // Nothing is left of the block, so what stands before it in its line goes too.
        if (shown.length <= start) return text.take(text.lastIndexOf('\n', maxOf(0, start - 1)) + 1)
    } while (shown.length < before)
    return shown + closing
}

private fun isHeadOfTable(
    text: String,
    start: Int,
    lineStart: Int,
): Boolean {
    fun hasBar(from: Int) = text.substring(from).trimStart(' ', '\t', '>').startsWith('|')
    return hasBar(lineStart) && (lineStart <= start || !hasBar(text.lastIndexOf('\n', lineStart - 2) + 1))
}

/** The place [at] which the words end that can be shown, and the signs that are missing there. */
private class LooseEnd(
    val at: Int,
    val closing: String,
) {
    companion object {
        fun of(
            text: String,
            start: Int,
        ): LooseEnd {
            val open = OpenSigns()
            var at = minOf(start, text.length)
            while (at < text.length) {
                val sign = text[at]
                val end =
                    when (sign) {
                        '\\' -> (at + 2).takeIf { it <= text.length }
                        '`' -> endOfCode(text, at)
                        '[' -> endOfBrackets(text, at)
                        '<' -> endOfTag(text, at)
                        '!' -> (at + 1).takeIf { it < text.length || (at > start && !text[at - 1].isWhitespace()) }
                        '*', '_', '~' -> text.endOfRun(at).takeIf { open.meet(text, at, it) }
                        else -> at + 1
                    }
                if (end == null) {
                    val isPicture = sign == '[' && at > start && text[at - 1] == '!'
                    return LooseEnd(if (isPicture) at - 1 else at, open.closing)
                }
                at = end
            }
            return LooseEnd(at, open.closing)
        }
    }
}

/** The parser follows no more signs into each other either. */
private const val MOST_OPEN = 100

/** The stars, lines and waves that wait for their other half. */
private class OpenSigns {
    private val open = mutableListOf<String>()

    val closing: String get() = open.asReversed().joinToString("")

    /** False if the text ends with these signs, so that nobody knows yet what they are. */
    fun meet(
        text: String,
        at: Int,
        end: Int,
    ): Boolean {
        val before = kindOf(text.getOrNull(at - 1))
        val after = kindOf(text.getOrNull(end))
        val canOpen = after != Kind.Space && (after != Kind.Mark || before != Kind.Letter)
        val canClose = before != Kind.Space && (before != Kind.Mark || after != Kind.Letter)
        val isInWord = text[at] == '_' && canOpen && canClose
        var left = end - at
        if (canClose && !(isInWord && after == Kind.Letter)) left = close(text[at], left, isAtEnd = end == text.length)
        // One wave alone mostly means "about", as in "~5 files".
        val isMeant = text[at] != '~' || left == 2
        val isOpening = left > 0 && canOpen && isMeant && !(isInWord && before == Kind.Letter)
        if (isOpening && open.size < MOST_OPEN) open += text.substring(end - left, end)
        return left == 0 || end < text.length
    }

    /** How many of the [count] signs close nothing. */
    private fun close(
        sign: Char,
        count: Int,
        isAtEnd: Boolean,
    ): Int {
        var left = count
        while (left > 0) {
            val place = open.indexOfLast { it.first() == sign }
            if (place < 0) break
            val length = open[place].length
            if ((isAtEnd && left < length) || (sign == '~' && left != length)) break
            while (open.size > place) open.removeAt(open.lastIndex)
            if (left < length) open += sign.toString().repeat(length - left)
            left = maxOf(0, left - length)
        }
        return left
    }

    private enum class Kind { Space, Mark, Letter }

    private fun kindOf(sign: Char?): Kind =
        when {
            sign == null || Characters.isWhitespaceCodePoint(sign.code) -> Kind.Space
            Characters.isPunctuationCodePoint(sign.code) -> Kind.Mark
            else -> Kind.Letter
        }
}

private fun String.endOfRun(at: Int): Int {
    var end = at
    while (end < length && this[end] == this[at]) end++
    return end
}

private fun endOfCode(
    text: String,
    at: Int,
): Int? {
    val inside = text.endOfRun(at)
    var next = text.indexOf('`', inside)
    while (next >= 0) {
        val end = text.endOfRun(next)
        if (end - next == inside - at) return end
        next = text.indexOf('`', end)
    }
    return null
}

/** The end of `[words](address)` or `[words]`. Null at the end of the text too, because an address could follow. */
private fun endOfBrackets(
    text: String,
    at: Int,
): Int? {
    val end = endOfPair(text, at, '[', ']') ?: return null
    return when (text.getOrNull(end)) {
        null -> null
        '(' -> endOfPair(text, end, '(', ')')
        else -> end
    }
}

private fun endOfPair(
    text: String,
    from: Int,
    opening: Char,
    closing: Char,
): Int? {
    var depth = 0
    var at = from
    while (at < text.length) {
        when (text[at]) {
            '\\' -> at++
            '`' -> at = (endOfCode(text, at) ?: return null) - 1
            opening -> depth++
            closing -> if (--depth == 0) return at + 1
        }
        at++
    }
    return null
}

private fun endOfTag(
    text: String,
    at: Int,
): Int? {
    val next = text.getOrNull(at + 1) ?: return null
    if (!next.isLetter() && next != '/' && next != '!') return at + 1
    val end = text.indexOfAny(charArrayOf('>', ' ', '\n'), at)
    return if (end < 0) null else end + 1
}
