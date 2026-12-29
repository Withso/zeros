package build.zeros.core.markdown

import org.commonmark.ext.autolink.AutolinkExtension
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.ext.task.list.items.TaskListItemsExtension
import org.commonmark.node.AbstractVisitor
import org.commonmark.node.BlockQuote
import org.commonmark.node.Code
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListBlock
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.IncludeSourceSpans
import org.commonmark.parser.Parser

/** Longer than any answer. What comes after it stays plain, so that one message can't hold up the chat. */
private const val LONGEST_TEXT = 200_000

/** On a phone no room is left inside so many quotes and lists. Deeper ones stay plain. */
private const val DEEPEST = 30

/** Short rows of a wide table are filled up, so a small text can become a huge table. */
private const val MOST_CELLS = 100_000

/** The parser looks at every open bracket again for every link. */
private const val MOST_LOOKS_AT_BRACKETS = 10_000_000L

private val parser = markdownParser(IncludeSourceSpans.BLOCKS)
private val withCodeLocations = markdownParser(IncludeSourceSpans.BLOCKS_AND_INLINES)

private fun markdownParser(spans: IncludeSourceSpans) =
    Parser
        .builder()
        .extensions(
            listOf(
                TablesExtension.create(),
                StrikethroughExtension.create(),
                TaskListItemsExtension.create(),
                AutolinkExtension.create(),
            ),
        ).includeSourceSpans(spans)
        .maxOpenBlockParsers(DEEPEST)
        .build()

/**
 * What an agent wrote in Markdown. While it [isBeingWritten], signs at its end that have no meaning yet are left out:
 * `**bo` is already bold, and a link, code between backticks or the row of a table appears once it is complete.
 */
public fun blocksOf(
    text: String,
    isBeingWritten: Boolean = false,
): List<Block> = readBlocks(text, isBeingWritten, null)

/** Leave the original Markdown intact outside hidden comments, including in code examples. */
internal fun visibleReview(text: String): String {
    if ("<!--" !in text) return text
    val code = BooleanArray(text.length)
    if (cellsIn(text) <= MOST_CELLS && looksAtBrackets(text) <= MOST_LOOKS_AT_BRACKETS) {
        withCodeLocations.parse(text).accept(
            object : AbstractVisitor() {
                private fun keep(node: Node) {
                    for (span in node.sourceSpans) {
                        code.fill(true, span.inputIndex, span.inputIndex + span.length)
                    }
                }

                override fun visit(node: Code) = keep(node)

                override fun visit(node: FencedCodeBlock) = keep(node)

                override fun visit(node: IndentedCodeBlock) = keep(node)
            },
        )
    }
    return buildString {
        var start = 0
        while (start < text.length) {
            val at = text.indexOf("<!--", start)
            if (at < 0) {
                append(text, start, text.length)
                break
            }
            append(text, start, at)
            if (code[at]) {
                append("<!--")
                start = at + 4
            } else {
                val end = text.indexOf("-->", at + 4)
                if (end < 0) break
                start = end + 3
            }
        }
    }
}

// Reusing a single long link hundreds of times must not create megabytes of clickable spans.
private const val MOST_REVIEW_DESTINATIONS = 128 * 1024

/** GitHub images are descriptions. Only the Markdown parser can tell HTML from literal example code. */
internal fun reviewBlocks(
    text: String,
    describe: (String) -> String,
): List<Block> = readBlocks(text, false, describe)

private fun readBlocks(
    text: String,
    isBeingWritten: Boolean,
    describe: ((String) -> String)?,
): List<Block> {
    val whole = text.replace("\r\n", "\n").replace('\r', '\n')
    val markdown = whole.substring(0, endOfMarkdown(whole))
    if (cellsIn(markdown) > MOST_CELLS || looksAtBrackets(markdown) > MOST_LOOKS_AT_BRACKETS) return plain(whole)
    val document = parser.parse(markdown)
    if (describe != null) {
        var destinationLength = 0L
        document.accept(
            object : AbstractVisitor() {
                override fun visit(link: Link) {
                    destinationLength += link.destination.length
                    visitChildren(link)
                }

                override fun visit(image: Image) {
                    destinationLength += image.destination.length
                    visitChildren(image)
                }

                override fun visit(htmlBlock: HtmlBlock) {
                    htmlBlock.literal = describe(htmlBlock.literal)
                }

                override fun visit(htmlInline: HtmlInline) {
                    htmlInline.literal = describe(htmlInline.literal)
                }
            },
        )
        if (destinationLength > MOST_REVIEW_DESTINATIONS) return plain(whole)
    }
    if (markdown.length < whole.length) return blocksIn(document) + plain(whole.substring(markdown.length))
    val ready = if (isBeingWritten) readyPart(markdown, document) else markdown
    return blocksIn(if (ready == markdown) document else parser.parse(ready))
}

private fun endOfMarkdown(text: String): Int {
    if (text.length <= LONGEST_TEXT) return text.length
    val lineEnd = text.lastIndexOf('\n', LONGEST_TEXT)
    return if (lineEnd > 0) lineEnd else LONGEST_TEXT
}

private val EMPTY_LINES = Regex("\\n[ \\t]*\\n\\s*")

private fun plain(text: String): List<Block> =
    text
        .split(EMPTY_LINES)
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .map { paragraph(it) }

private fun paragraph(
    text: String,
    isStrong: Boolean = false,
) = Block.Paragraph(listOf(Span(text, isStrong = isStrong)))

/** At most as many cells as this has the text in its tables, with the ones that are filled up. */
private fun cellsIn(text: String): Long {
    var cells = 0L
    var columns = 0
    var hadBar = false
    for (line in text.lineSequence()) {
        val hasBar = '|' in line
        if (!hasBar) {
            columns = 0
        } else if (hadBar && columns == 0 && line.all { it in "|:->" || it.isWhitespace() }) {
            columns = line.count { it == '|' } + 1
        }
        cells += columns
        hadBar = hasBar
    }
    return cells
}

private fun looksAtBrackets(text: String): Long {
    var links = 0L
    var open = 0L
    var mostOpen = 0L
    var before = ' '
    for (sign in text) {
        when {
            sign == '[' -> mostOpen = maxOf(mostOpen, ++open)
            sign == ']' && open > 0 -> open--
            sign == '(' && before == ']' -> links++
        }
        before = sign
    }
    return links * mostOpen
}

internal val Node.children: Sequence<Node> get() = generateSequence(firstChild) { it.next }

private fun blocksIn(parent: Node): List<Block> = parent.children.flatMap { blocksFrom(it) }.toList()

private fun blocksFrom(node: Node): List<Block> =
    when (node) {
        is Paragraph -> {
            Words(takesPictures = true).also { it.addAll(node) }.blocks()
        }

        is Heading -> {
            spansIn(node).let { if (it.isEmpty()) emptyList() else listOf(Block.Heading(node.level, it)) }
        }

        is ListBlock -> {
            val first = (node as? OrderedList)?.let { it.markerStartNumber ?: 1 }
            listOf(Block.Items(node.children.map { item(it) }.toList(), first))
        }

        is BlockQuote -> {
            blocksIn(node).let { if (it.isEmpty()) emptyList() else listOf(Block.Quote(withTitle(it))) }
        }

        is FencedCodeBlock -> {
            listOf(Block.Code(languageIn(node.info.orEmpty().trim()), node.literal.removeSuffix("\n")))
        }

        is IndentedCodeBlock -> {
            listOf(Block.Code(null, node.literal.removeSuffix("\n")))
        }

        is HtmlBlock -> {
            wordsInHtml(node.literal).let { if (it.isEmpty()) emptyList() else listOf(paragraph(it)) }
        }

        is ThematicBreak -> {
            listOf(Block.Line)
        }

        is TableBlock -> {
            val rows = node.children.flatMap { it.children }.map { row -> row.children.map { spansIn(it) }.toList() }
            rows.toList().let { listOf(Block.Table(it.first(), it.drop(1))) }
        }

        else -> {
            emptyList()
        }
    }

private fun item(node: Node) = Item(blocksIn(node), (node.firstChild as? TaskListItemMarker)?.isChecked)

private fun spansIn(node: Node): List<Span> = Words(takesPictures = false).also { it.addAll(node) }.spans()

private val CALLOUT = Regex("\\[!(note|tip|important|warning|caution)][ \\t]*(?:\\n|\\z)", RegexOption.IGNORE_CASE)

/** `> [!NOTE]` on the first line of a quote is its title, as on GitHub. */
private fun withTitle(quote: List<Block>): List<Block> {
    val first = quote.first() as? Block.Paragraph ?: return quote
    val sign = CALLOUT.matchAt(first.words.first().text, 0) ?: return quote
    val title = sign.groupValues[1].lowercase().replaceFirstChar { it.uppercase() }
    val words = first.words.first().let { it.copy(text = it.text.substring(sign.range.last + 1)) }
    val rest = (listOf(words) + first.words.drop(1)).filter { it.text.isNotEmpty() }
    return listOf(paragraph(title, isStrong = true)) + listOf(Block.Paragraph(rest)).filter { rest.isNotEmpty() } +
        quote.drop(1)
}

private val PLACE_IN_FILE = Regex("\\d+:\\d+:(.+)")

/** Agents also write "ts title=…", "swift:App/Row.swift" or, for lines of a file, "12:20:App/Row.swift". */
private fun languageIn(info: String): String? {
    PLACE_IN_FILE.matchEntire(info)?.let { return languageOf(it.groupValues[1]) }
    return info.takeWhile { it.isLetterOrDigit() || it in "+-#._" }.ifEmpty { null }
}
