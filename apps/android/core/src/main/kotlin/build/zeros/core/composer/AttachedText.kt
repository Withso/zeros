package build.zeros.core.composer

import build.zeros.core.markdown.visibleReview
import java.net.URI
import java.net.URISyntaxException
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

// A quote, a comment and another chat reach the agent as small files, with the names and the words of the Mac.

private val QUOTE_TIME = DateTimeFormatter.ofPattern("yyyy-MM-dd_HH-mm-ss")

internal fun TileContent.Quote.fileName(now: LocalDateTime): String = "chat-selection-${QUOTE_TIME.format(now)}.txt"

/** Who said it, where, and the comment itself. */
internal val TileContent.Comment.document: String
    get() {
        source?.let { return if (it.bodyStart == null) visibleReview(it.document) else it.document }
        val pull = url?.let(::pullRequest)
        val heading =
            when {
                pull == null -> "Private workspace note"
                path == null -> "GitHub PR $pull conversation comment"
                else -> "GitHub PR $pull thread comment"
            }
        val facts =
            listOfNotNull(
                path?.let { "File: `${if (line == null) it else "$it:$line"}`" },
                url?.let { "Link: $it" },
            )
        return (
            listOf(
                "# $heading by $author",
                "",
            ) + facts + listOf("", text.trim())
        ).joinToString("\n", postfix = "\n")
    }

internal val TileContent.Comment.fileName: String
    get() {
        val pull = source?.number?.toString() ?: url?.let(::pullRequest)?.substringAfter('#')
        val place = path?.substringAfterLast('/')?.asFileName()
        val about =
            when {
                place.isNullOrEmpty() -> "comment-${author.asFileName().ifEmpty { "github" }}"
                line == null -> place
                else -> "$place-L$line"
            }
        return listOfNotNull(pull?.let { "pr$it" }, about).joinToString("-") + ".md"
    }

private fun String.asFileName(): String = replace(Regex("[^A-Za-z0-9._-]+"), "-").trim('-').take(LONGEST_NAME)

/** `owner/repository#42` from the address of something in a pull request. */
private fun pullRequest(url: String): String? {
    val path =
        try {
            URI(url).path.orEmpty()
        } catch (_: URISyntaxException) {
            return null
        }
    val (owner, repository, number) =
        Regex("^/([^/]+)/([^/]+)/pull/(\\d+)(?:/|$)").find(path)?.destructured
            ?: return null
    return "$owner/$repository#$number"
}

internal val TileContent.Chat.fileName: String
    get() {
        val name =
            title
                .lowercase()
                .replace(Regex("[^a-z0-9]+"), "-")
                .trim('-')
                .take(LONGEST_NAME)
                .trimEnd('-')
        return "${name.ifEmpty { "chat" }}.concise.txt"
    }

private const val LONGEST_NAME = 48

/** What a person asked, and what the agent said at the end of its work. */
public data class ChatTurn(
    /** Null when the agent began by itself. */
    val request: String?,
    /** The files that came with the request, such as "spec.md (text/markdown)". */
    val attachments: List<String> = emptyList(),
    val answers: List<String> = emptyList(),
)

/**
 * Another chat as the Mac attaches it: every request with its last answer, without the work between them. In [room]
 * bytes, and when it is longer, the newest part is the one that counts.
 */
public fun conciseTranscript(
    title: String,
    turns: List<ChatTurn>,
    at: Instant,
    room: Int,
): String {
    val stamp = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm'Z'").format(at.atOffset(ZoneOffset.UTC))
    val head = "# ${title.trim().ifEmpty { "Untitled chat" }}\n\n$stamp · concise transcript\n\n---"
    val sections = turns.map { it.section }.filter { it.isNotEmpty() }
    val free = room - "$head\n\n$OMITTED\n\n\n".bytes
    var left = free
    val kept =
        sections.takeLastWhile {
            left -= "\n\n$it".bytes
            left >= 0
        }
    val newest = kept.ifEmpty { listOfNotNull(sections.lastOrNull()?.end(free)?.ifEmpty { null }) }
    val cut = OMITTED.takeIf { newest != sections }
    return (listOfNotNull(head, cut) + newest).joinToString("\n\n", postfix = "\n")
}

private val String.bytes: Int get() = encodeToByteArray().size

/** As much of its end as fits into [room] bytes. */
private fun String.end(room: Int): String {
    var start = length
    var left = room
    while (start > 0) {
        val letter = codePointBefore(start)
        val width = Character.charCount(letter)
        left -= substring(start - width, start).bytes
        if (left < 0) break
        start -= width
    }
    return substring(start)
}

private val ChatTurn.section: String
    get() {
        val asked = request?.let { "## User\n\n${it.shortened.ifEmpty { "_(empty message)_" }}" }
        val files = attachments.takeIf { it.isNotEmpty() }?.let { "Attachments: ${it.joinToString().shortened}" }
        val said = answers.filter { it.isNotBlank() }.map { "## Assistant\n\n${it.shortened}" }
        return (listOfNotNull(asked, files) + said).joinToString("\n\n")
    }

private val String.shortened: String
    get() {
        val text = trimEnd()
        if (text.length <= LONGEST_MESSAGE) return text
        val head = text.take(LONGEST_MESSAGE).dropLastWhile { it.isHighSurrogate() }
        return "$head\n… (${text.length - head.length} more characters)"
    }

private const val LONGEST_MESSAGE = 20_000
private const val OMITTED = "_… earlier messages omitted (transcript too large to copy in full)._"
