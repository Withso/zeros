package build.zeros.core.turns

import build.zeros.core.WireJson
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.Target
import build.zeros.core.markdown.toTable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject

// Agents show charts and pages with a tool of Zeros. What the tool gives back is all that is shown.

/** What an agent showed with this call, as a message that stands in the chat by itself. Null for every other call. */
internal fun Entry.Call.presented(): Said? {
    if (status != Entry.Call.Status.Completed) return null
    return when (serviceTool()?.takeIf { it.isOwn }?.tool) {
        SHOWS_CHART -> given(CHART)?.let { shown(PresentedDocument(it).blocks()) }
        SHOWS_PAGE -> given(PAGE)?.toPage()?.let(::shown)
        else -> null
    }
}

/** What an agent wants with one of these tools. Null for any other tool. */
internal val ServiceTool.presenting: String? get() = if (isOwn) PRESENTING[tool] else null

private fun Entry.Call.shown(blocks: List<Block>): Said? =
    if (blocks.isEmpty()) null else Said(id, blocks.plainText(), blocks, at)

/** What stands behind the [sign] that the tool puts in front of it. */
private fun Entry.Call.given(sign: String): JsonObject? {
    val texts = content.mapNotNull { it["content"].fields?.words("text") }
    val text = texts.firstOrNull { it.startsWith(sign) } ?: output().text.takeIf { it.startsWith(sign) }
    val json = text?.removePrefix(sign) ?: return null
    if (json.length > LONGEST || depthOf(json) > DEEPEST) return null
    return try {
        WireJson.parseToJsonElement(json).fields
    } catch (_: SerializationException) {
        null
    }
}

/** How many lists stand inside each other. The parser can't read any number of them. */
private fun depthOf(json: String): Int {
    var depth = 0
    var deepest = 0
    var isText = false
    var at = 0
    while (at < json.length) {
        when (json[at]) {
            '"' -> isText = !isText
            '\\' -> at++
            '[', '{' -> if (!isText) deepest = maxOf(deepest, ++depth)
            ']', '}' -> if (!isText) depth--
        }
        at++
    }
    return deepest
}

/** A page is a file of the workspace, or it is small and comes along. The app shows how it is written. */
private fun JsonObject.toPage(): List<Block>? {
    val path = this["path"].string?.takeIf(::isPage)
    val page =
        if (path == null) {
            Block.Code("html", words("html") ?: return null)
        } else {
            Block.Paragraph(listOf(Span(path.fileName(), target = Target.File(path))))
        }
    return listOfNotNull(words("title")?.let { heading(TITLE, it) }, page)
}

/** The same names that the tool itself takes. */
private fun isPage(path: String): Boolean =
    path.length <= LONGEST_PATH &&
        PAGE_NAME.containsMatchIn(path) &&
        !FOREIGN.containsMatchIn(path) &&
        path.split('/').none { it.isEmpty() || it == "." || it == ".." }

internal fun heading(
    level: Int,
    text: String,
) = Block.Heading(level, listOf(Span(text.trim())))

/** For Copy. A spreadsheet takes a table with tabs. */
private fun List<Block>.plainText(between: String = "\n\n"): String =
    map { it.plainText() }.filter { it.isNotBlank() }.joinToString(between)

private fun Block.plainText(): String =
    when (this) {
        is Block.Paragraph -> words.joinToString("") { it.plainText() }
        is Block.Heading -> words.text()
        is Block.Items -> itemLines()
        is Block.Quote -> blocks.plainText()
        is Block.Code -> text
        is Block.Table -> (listOf(head) + rows).joinToString("\n") { it.withTabs() }
        is Block.Chart -> listOf(title, toTable().plainText()).filter { it.isNotEmpty() }.joinToString("\n")
        is Block.Picture -> description
        Block.Line -> ""
    }

/** The sign of a file has only its name on it. */
private fun Span.plainText(): String = (target as? Target.File)?.path?.takeIf { it.endsWith(text) } ?: text

private fun Block.Items.itemLines(): String =
    items
        .mapIndexed { index, item ->
            val mark = first?.let { "${it + index}. " } ?: "- "
            mark + item.blocks.plainText(between = "\n").replace("\n", "\n" + " ".repeat(mark.length))
        }.joinToString("\n")

private fun List<List<Span>>.withTabs(): String = joinToString("\t") { it.text().replace(BREAKS, " ") }

/** The level of the title above everything. The parts below it look the same, but a screen reader tells them apart. */
internal const val TITLE = 3

private const val SHOWS_CHART = "visualize_present"
private const val SHOWS_PAGE = "artifact_present"
private val PRESENTING =
    mapOf(
        "visualize_create" to "Prepare a chart",
        "visualize_compile" to "Check a chart",
        SHOWS_CHART to "Show a chart",
        SHOWS_PAGE to "Show a page",
    )

private const val CHART = "zeros-visualization-v1\n"
private const val PAGE = "zeros-html-artifact-v1\n"

/** The tool gives no more than this. */
private const val LONGEST = 48_000
private const val DEEPEST = 32
private const val LONGEST_PATH = 512
private val PAGE_NAME = Regex("\\.html?\\z", RegexOption.IGNORE_CASE)

/** Such a path doesn't begin in the folder of the workspace. */
private val FOREIGN = Regex("^[/~]|^[A-Za-z]:|[\\\\\u0000]")
private val BREAKS = Regex("[\\t\\r\\n]+")
