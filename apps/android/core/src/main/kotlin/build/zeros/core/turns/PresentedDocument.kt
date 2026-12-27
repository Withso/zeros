package build.zeros.core.turns

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.markdown.Span
import build.zeros.core.markdown.blocksOf
import build.zeros.core.markdown.numberWords
import build.zeros.core.markdown.withUnit
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * A document of the tool for charts, in the blocks that an answer has. A part that is broken or unknown is left out.
 * The app has no switches for it, so everything shows what it shows first on the Mac.
 */
internal class PresentedDocument(
    private val document: JsonObject,
) {
    private val data = PresentedData(document)
    private val parts =
        document["blocks"]
            .elements
            .orEmpty()
            .take(MOST_PARTS)
            .mapNotNull { it.fields }

    /** Empty if there is nothing in it to show. */
    fun blocks(): List<Block> {
        val title = document["title"].label
        val subtitle = document["subtitle"].label
        // A chart alone has the title of the document in its box, where the tool only wrote the names of its columns.
        val lone = parts.singleOrNull()?.takeIf { subtitle == null && it.isNamedByTool(title) }
        val shown = if (lone == null) parts() else chart(lone, title, TITLE)
        if (shown.isEmpty()) return emptyList()
        return buildList {
            if (title != null && lone == null) add(heading(TITLE, title))
            if (subtitle != null) add(paragraph(Span(subtitle)))
            document["insight"].label?.let { addAll(blocksOf(it)) }
            // What the numbers were computed with.
            addAll(items(data.sliders.map { item(it.name, numberWords(it.value)) }))
            addAll(shown)
            document["source"].label?.let { add(paragraph(Span(it, isSlanted = true))) }
        }
    }

    private fun parts(): List<Block> {
        var tab: String? = null
        return parts.flatMap { part ->
            val blocks = blocksOf(part)
            val own = part["tab"].label
            val name = own?.takeIf { it != tab && blocks.isNotEmpty() }
            if (own == null || name != null) tab = own
            listOfNotNull(name?.let { heading(TITLE, it) }) + blocks
        }
    }

    private fun blocksOf(part: JsonObject): List<Block> {
        val title = part["title"].label
        val blocks =
            when (part["kind"].string) {
                "chart" -> return chart(part, title)
                "callout" -> return callout(part, title)
                "text" -> part.words("text")?.let(::blocksOf).orEmpty()
                "metrics" -> items(part.items { metric(it) })
                "table" -> listOfNotNull(data.table(part["columns"].elements?.map { it.string }))
                "mermaid" -> listOfNotNull(part.words("source")?.let { Block.Code("mermaid", it) })
                "code" -> listOfNotNull(part.words("text")?.let { Block.Code(null, it) })
                "timeline", "list" -> items(part.items { entry(it) })
                "progress" -> items(part.items { progress(it) })
                "properties" -> items(part["items"].elements.orEmpty().mapNotNull { property(it) })
                "canvas" -> canvas(part)
                else -> emptyList()
            }
        return if (title == null || blocks.isEmpty()) blocks else listOf(heading(PART, title)) + blocks
    }

    private fun chart(
        part: JsonObject,
        title: String?,
        level: Int = PART,
    ): List<Block> {
        val chart = data.chart(part, title.orEmpty())
        if (chart != null) return listOf(chart)
        val measures = part["y"].elements.orEmpty().map { it.string }
        val names = listOf(part["x"].string, part["group"].string) + measures
        val table = data.table(names) ?: return emptyList()
        val unit = part["unit"].label?.let { "($it)" }
        val name = listOfNotNull(title, unit).joinToString(" ")
        return listOfNotNull(name.takeIf { it.isNotEmpty() }?.let { heading(level, it) }, table)
    }

    private fun callout(
        part: JsonObject,
        title: String?,
    ): List<Block> {
        val text = part.words("text")?.let(::blocksOf).orEmpty()
        val blocks = listOfNotNull(title?.let { paragraph(Span(it, isStrong = true)) }) + text
        return if (text.isEmpty()) emptyList() else listOf(Block.Quote(blocks))
    }

    private fun metric(item: JsonObject): Item? {
        val unit = item["unit"].label
        val detail = item["detail"].label
        val column = item["column"].string
        if (column == null) {
            val value = item["value"].let { it.label ?: it.number?.let(::numberWords) } ?: return null
            return item(item["label"].label ?: return null, withUnit(value, unit), below = detail)
        }
        val measured = data.measured(column, item["aggregate"].string.orEmpty(), period) ?: return null
        val value = if (measured.takesUnit) withUnit(measured.words, unit) else measured.words
        return item(item["label"].label ?: column, value, below = detail ?: measured.detail)
    }

    /** What the rows are ordered by: "last" is the last one of these. */
    private val period: String? by lazy(LazyThreadSafetyMode.NONE) {
        parts.firstOrNull { it["kind"].string == "chart" && it["chart"].string != "scatter" }?.get("x").string
    }

    private fun entry(item: JsonObject): Item? {
        val beside = listOf("badge", "time").map { item[it].label }
        return item(item["label"].label ?: return null, item["value"].label, beside, item["detail"].label)
    }

    private fun progress(item: JsonObject): Item? {
        val value = item["value"].number ?: return null
        val most = item["max"].number ?: WHOLE
        return item(item["label"].label ?: return null, "${numberWords(value)} / ${numberWords(most)}")
    }

    private fun property(item: JsonElement): Item? {
        val number =
            item.elements
                ?.getOrNull(1)
                .number
                ?.let(::numberWords)
        return item(item.at(0) ?: return null, item.at(1) ?: number ?: return null)
    }

    /** The boxes of a drawing, and which one leads to which. */
    private fun canvas(part: JsonObject): List<Block> {
        val nodes =
            part["nodes"]
                .elements
                .orEmpty()
                .mapNotNull { it.fields }
                .filter { it["id"].label != null }
        val names = nodes.associate { it["id"].label to (it["label"].label ?: it["id"].label) }
        val boxes =
            nodes.map { node ->
                val beside = listOf("badge", "group").map { node[it].label }
                item(names[node["id"].label].orEmpty(), null, beside, node["detail"].label)
            }
        val lines =
            part["edges"].elements.orEmpty().mapNotNull { edge ->
                val from = edge.at(0) ?: return@mapNotNull null
                val to = edge.at(1) ?: return@mapNotNull null
                val words = "${names[from] ?: from} → ${names[to] ?: to}" + behind(edge.at(2))
                Item(listOf(paragraph(Span(words))))
            }
        return items(boxes) + items(lines)
    }

    private fun JsonObject.items(read: (JsonObject) -> Item?): List<Item> =
        this["items"].elements.orEmpty().mapNotNull { it.fields?.let(read) }

    /** If the title of a chart says no more than the title of the document and the names of the columns. */
    private fun JsonObject.isNamedByTool(title: String?): Boolean {
        val x = this["x"].string
        val names = listOf(title, "By $x", "${this["y"].elements?.firstOrNull().string} by $x")
        return title != null && this["kind"].string == "chart" && this["tab"].label == null &&
            this["title"].label in names.map { it?.take(LONGEST_LABEL)?.trim() }
    }
}

private fun items(items: List<Item>): List<Block> =
    if (items.isEmpty()) emptyList() else listOf(Block.Items(items, null))

/** "**Start time** 0.8 s", what else is known behind it, and the small print below. */
private fun item(
    name: String,
    value: String?,
    beside: List<String?> = emptyList(),
    below: String? = null,
): Item {
    val more =
        buildString {
            if (value != null) append(" $value")
            beside.forEach { append(behind(it)) }
            if (below != null) append("\n$below")
        }
    val words = listOf(Span(name, isStrong = true), Span(more)).filter { it.text.isNotEmpty() }
    return Item(listOf(Block.Paragraph(words)))
}

private fun behind(words: String?): String = if (words == null) "" else " · $words"

private fun paragraph(words: Span) = Block.Paragraph(listOf(words))

/** The words at one place of a list. */
private fun JsonElement.at(place: Int): String? = elements?.getOrNull(place).label

/** Words that name something. */
internal val JsonElement?.label: String? get() = string?.trim()?.takeIf { it.isNotEmpty() }

/** The level of the title of one part. */
private const val PART = TITLE + 1

private const val MOST_PARTS = 20
private const val LONGEST_LABEL = 100
private const val WHOLE = 100.0
