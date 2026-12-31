package build.zeros.core.pulls

import build.zeros.core.composer.CommentSource
import build.zeros.core.composer.TileContent
import build.zeros.core.known
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.reviewBlocks
import build.zeros.core.markdown.visibleReview

public class PullComments internal constructor(
    public val items: List<PullComment>,
    public val threadsTruncated: Boolean,
    public val inlineKnown: Boolean,
)

public class CommentMessage internal constructor(
    public val author: String,
    public val body: String,
) {
    internal val visible by lazy { visibleReview(body) }

    public fun blocks(): List<Block> = commentBlocks(visible)
}

/** A snapshot of the conversation, including its destination even if the branch moves on. */
public class PullComment internal constructor(
    public val id: String,
    public val repository: String,
    public val number: Int,
    public val first: CommentMessage,
    public val url: String?,
    public val createdAt: Long,
    private val bot: Boolean,
    private val canonical: String,
    public val path: String? = null,
    public val line: Int? = null,
    private val start: Int? = null,
    private val removed: Boolean = false,
    public val replies: List<CommentMessage> = emptyList(),
    public val commentsTruncated: Boolean = false,
    private val picked: TileContent.Comment? = null,
) {
    /** Only visible rows parse Markdown, and replies are read only in the sheet. */
    public val preview: List<Span> by lazy {
        val visible = first.visible.trimStart('\n', '\r')
        val text = visible.take(PREVIEW_LIMIT).dropLastWhile { it.isHighSurrogate() }
        commentBlocks(text).readingText().ifEmpty { listOf(Span("Comment")) }
    }

    /** Reopen the saved text. Only the page behind it follows edits on GitHub. */
    public fun attached(tile: TileContent.Comment): PullComment {
        val source = checkNotNull(tile.source)
        val document = source.document
        val starts = source.replyStarts
        val end = starts.firstOrNull()?.minus(REPLIES.length) ?: document.length
        val body = document.substring(source.bodyStart ?: 0, end).removeSuffix("\n")
        val replies =
            starts.mapIndexed { index, from ->
                val part = document.substring(from, starts.getOrNull(index + 1) ?: document.length)
                val author = part.removePrefix("\n**").substringBefore("**:\n")
                val text =
                    part.substringAfter("**:\n").removeSuffix("\n").splitToSequence('\n').joinToString("\n") {
                        it.removePrefix(">").removePrefix(" ")
                    }
                CommentMessage(author, text)
            }
        return PullComment(
            tile.id,
            source.repository,
            source.number,
            CommentMessage(tile.author, body),
            tile.url,
            createdAt,
            bot,
            canonical,
            tile.path,
            tile.line,
            replies = replies,
            picked = tile,
        )
    }

    public fun tile(): TileContent.Comment {
        picked?.let { return it }
        val lineOfText =
            preview
                .joinToString("") { it.text }
                .lineSequence()
                .firstOrNull { it.isNotBlank() }
                .orEmpty()
        val title =
            lineOfText.trim().split(spaces, limit = 5).take(4).joinToString(" ").take(160).dropLastWhile {
                it.isHighSurrogate()
            }
        val starts = mutableListOf<Int>()
        val document = document(starts)
        val bodyStart = starts.removeAt(0)
        return TileContent.Comment(
            id,
            first.author,
            title,
            path,
            line,
            url,
            CommentSource(repository, number, document, starts, bodyStart),
        )
    }

    /** The file format is shared with reviewCommentDocument on the Mac, including the line breaks in a quoted reply. */
    private fun document(starts: MutableList<Int>): String =
        buildString {
            val kind =
                when {
                    path != null -> "thread comment"
                    id.startsWith("review:") -> "review"
                    else -> "conversation comment"
                }
            append("# GitHub PR $canonical#$number $kind by ${first.author}")
            if (bot) append(" (bot)")
            append("\n\n")
            if (path != null && line != null) {
                append("File: `$path:")
                if (start != null && start < line) append("$start–")
                append("$line`")
                if (removed) append(" (removed side)")
                append("\nStatus: unresolved\n")
            }
            if (url != null) append("Link: $url\n")
            append('\n')
            starts += length
            append(first.visible).append('\n')
            if (replies.isNotEmpty()) append(REPLIES)
            for (reply in replies) {
                starts += length
                append("\n**${reply.author}**:\n")
                for (line in reply.visible.splitToSequence('\n')) {
                    append('>')
                    if (line.isNotEmpty()) append(' ').append(line)
                    append('\n')
                }
            }
        }
}

internal fun comments(
    repository: String,
    number: Int,
    timeline: List<GithubReview>?,
    inline: GithubInlineReview?,
    canonical: String?,
): PullComments {
    val ordinary =
        timeline.orEmpty().mapNotNull { review ->
            if (review.body.withoutHiddenText().isBlank()) return@mapNotNull null
            val kind =
                when (review.kind.known) {
                    GithubReviewKind.Review -> "review"
                    GithubReviewKind.Comment -> "comment"
                    null -> return@mapNotNull null
                }
            val bot = review.author.endsWith("[bot]", ignoreCase = true)
            val name = if (bot) review.author.dropLast(5) else review.author
            PullComment(
                "$kind:${review.id}",
                repository,
                number,
                CommentMessage(name, review.body),
                review.url?.takeIf { it.isWebAddress },
                review.createdAt,
                bot,
                canonical ?: repository,
            )
        }
    val threads =
        inline?.threads.orEmpty().mapNotNull { thread ->
            val first = thread.comments.firstOrNull() ?: return@mapNotNull null
            if (thread.isResolved || thread.isOutdated || thread.line == null) return@mapNotNull null
            PullComment(
                "github:${thread.id}",
                repository,
                number,
                first.message(),
                first.url?.takeIf { it.isWebAddress },
                first.createdAt,
                first.author.kind.known == GithubAuthorKind.Bot ||
                    first.author.login.endsWith("[bot]", ignoreCase = true),
                canonical = canonical ?: repository,
                path = thread.path,
                line = thread.line,
                start = thread.startLine ?: thread.originalStartLine,
                removed = thread.side.known == GithubSide.LEFT,
                replies = thread.comments.drop(1).map { it.message() },
                commentsTruncated = thread.commentsTruncated,
            )
        }
    return PullComments(
        (ordinary + threads).sortedBy { it.createdAt },
        threadsTruncated = inline?.threadsTruncated == true,
        inlineKnown = inline != null,
    )
}

private fun GithubComment.message() = CommentMessage(author.login, body)

private const val REPLIES = "\n## Replies\n"
private const val PREVIEW_LIMIT = 2_000
private val spaces = Regex("""\s+""")
private val hidden = Regex("<!--[\\s\\S]*?(?:-->|\\z)")
private val image = Regex("""<img\b[^<>]*>""", RegexOption.IGNORE_CASE)
private val description = Regex("""\balt\s*=\s*["']([^"']*)["']""", RegexOption.IGNORE_CASE)

private fun String.withoutHiddenText(): String = if ("<!--" in this) replace(hidden, "\n") else this

private fun commentBlocks(body: String): List<Block> =
    reviewBlocks(body) { html ->
        html.replace(image) {
            description
                .find(it.value)
                ?.groupValues
                ?.get(1)
                ?.ifBlank { null } ?: "Image"
        }
    }.map {
        if (it is Block.Picture) Block.Paragraph(listOf(Span(it.description.ifBlank { "Image" }))) else it
    }

private fun List<Block>.readingText(): List<Span> =
    buildList<Span> {
        fun words(blocks: List<Block>) {
            for (block in blocks) {
                if (isNotEmpty() && last().text != "\n") add(Span("\n"))
                when (block) {
                    is Block.Paragraph -> {
                        addAll(block.words)
                    }

                    is Block.Heading -> {
                        addAll(block.words)
                    }

                    is Block.Items -> {
                        block.items.forEach { words(it.blocks) }
                    }

                    is Block.Quote -> {
                        words(block.blocks)
                    }

                    is Block.Code -> {
                        add(Span(block.text, isCode = true))
                    }

                    is Block.Table -> {
                        (listOf(block.head) + block.rows).forEach { row ->
                            row.forEach { cell ->
                                addAll(cell)
                                add(Span(" "))
                            }
                        }
                    }

                    is Block.Chart -> {
                        add(Span(block.title))
                    }

                    is Block.Picture -> {
                        add(Span(block.description))
                    }

                    Block.Line -> {
                        continue
                    }
                }
            }
        }
        words(this@readingText)
    }.map { Span(it.text, isCode = it.isCode) }

public fun PullRequestDetails.descriptionBlocks(): List<Block> = commentBlocks(visibleReview(description.orEmpty()))
