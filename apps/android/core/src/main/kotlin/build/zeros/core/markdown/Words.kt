package build.zeros.core.markdown

import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.HardLineBreak
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.Link
import org.commonmark.node.Node
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text

/** Collects the words of one block. Neighbours that look the same become one [Span]. */
internal class Words(
    /** Otherwise a picture is only its description, for example in a table. */
    private val takesPictures: Boolean,
) {
    private val blocks = mutableListOf<Block>()
    private val spans = mutableListOf<Span>()
    private val text = StringBuilder()
    private var look = PLAIN

    /** For a block that takes no pictures. */
    fun spans(): List<Span> {
        finishSpan()
        val words = spans.dropWhile { it.text.isBlank() }.dropLastWhile { it.text.isBlank() }
        spans.clear()
        return words.mapIndexed { place, span ->
            val start = if (place == 0) span.text.trimStart() else span.text
            span.copy(text = if (place == words.lastIndex) start.trimEnd() else start)
        }
    }

    fun blocks(): List<Block> {
        finishParagraph()
        return blocks
    }

    /** An answer keeps its single line breaks, as in the Mac app. */
    fun addAll(
        parent: Node,
        look: Span = PLAIN,
    ) {
        for (node in parent.children) {
            when (node) {
                is Text -> add(node.literal, look)
                is Code -> addCode(node.literal, look)
                is SoftLineBreak, is HardLineBreak -> add("\n", look)
                is StrongEmphasis -> addAll(node, look.copy(isStrong = true))
                is Emphasis -> addAll(node, look.copy(isSlanted = true))
                is Strikethrough -> addAll(node, look.copy(isStruck = true))
                is Link -> addLink(node, look)
                is Image -> addPicture(node, look)
                is HtmlInline -> add(withoutTags(node.literal), look)
            }
        }
    }

    private fun add(
        words: String,
        look: Span,
    ) {
        if (words.isEmpty()) return
        // Two files in a row are two signs, also if they are the same.
        if (look != this.look || look.target is Target.File) finishSpan()
        this.look = look
        text.append(words)
    }

    private fun addCode(
        code: String,
        look: Span,
    ) {
        val file = if (look.target == null) fileInCode(code) else null
        if (file != null) add(nameOf(code), look.copy(target = file)) else add(code, look.copy(isCode = true))
    }

    private fun addLink(
        link: Link,
        look: Span,
    ) {
        val target = targetOf(link.destination)
        when {
            target is Target.File -> add(nameOf(wordsIn(link).ifBlank { target.path }), look.copy(target = target))
            target != null && link.firstChild == null -> add(link.destination, look.copy(target = target))
            else -> addAll(link, look.copy(target = target))
        }
    }

    private fun addPicture(
        image: Image,
        look: Span,
    ) {
        val description = wordsIn(image)
        val address = pictureAddress(image.destination)
        if (address != null && takesPictures && look.target == null) {
            finishParagraph()
            blocks += Block.Picture(address, description)
        } else {
            add(description, look.copy(target = look.target ?: targetOf(image.destination)))
        }
    }

    private fun finishSpan() {
        if (text.isNotEmpty()) spans += look.copy(text = text.toString())
        text.setLength(0)
    }

    private fun finishParagraph() {
        val words = spans()
        if (words.isNotEmpty()) blocks += Block.Paragraph(words)
    }

    private companion object {
        val PLAIN = Span("")
    }
}

private fun wordsIn(node: Node): String =
    node.children.joinToString("") {
        when (it) {
            is Text -> it.literal
            is Code -> it.literal
            is SoftLineBreak, is HardLineBreak -> " "
            else -> wordsIn(it)
        }
    }

/** The sign of a file shows its name without the folders. Other words for it stay as they are. */
private fun nameOf(words: String): String =
    if (words.any { it.isWhitespace() }) words else words.trimEnd('/').substringAfterLast('/').ifEmpty { words }
