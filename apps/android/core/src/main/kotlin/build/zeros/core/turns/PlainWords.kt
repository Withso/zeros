package build.zeros.core.turns

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Span

/** The first line that has words in it, as plain text. */
internal fun List<Block>.firstLine(): String? = lines().firstOrNull()?.cutTo(LONGEST_LINE)

/** All words on one line, as plain text. */
internal fun List<Block>.oneLine(): String {
    val line = StringBuilder()
    for (words in lines()) {
        if (line.length > LONGEST_LINE) break
        if (line.isNotEmpty()) line.append(' ')
        line.append(words)
    }
    return line.toString().cutTo(LONGEST_LINE)
}

private fun List<Block>.lines(): Sequence<String> =
    asSequence().flatMap { it.lines() }.map { it.trim() }.filter { it.isNotEmpty() }

private fun Block.lines(): Sequence<String> =
    when (this) {
        is Block.Paragraph -> words.text().lineSequence()
        is Block.Heading -> words.text().lineSequence()
        is Block.Items -> items.asSequence().flatMap { it.blocks.lines() }
        is Block.Quote -> blocks.lines()
        is Block.Code -> text.lineSequence()
        is Block.Table -> (sequenceOf(head) + rows).map { row -> row.joinToString(" ") { it.text() } }
        is Block.Chart -> sequenceOf(title)
        is Block.Picture -> sequenceOf(description)
        Block.Line -> emptySequence()
    }

internal fun List<Span>.text(): String = joinToString("") { it.text }

/** More fits in no row. */
private const val LONGEST_LINE = 300
