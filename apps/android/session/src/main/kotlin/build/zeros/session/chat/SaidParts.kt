package build.zeros.session.chat

import androidx.compose.runtime.Immutable
import build.zeros.core.markdown.Block
import build.zeros.core.markdown.Item
import build.zeros.core.turns.ChatItem
import build.zeros.core.turns.Said
import build.zeros.core.turns.Turning

@Immutable
internal data class ShownLine(
    val key: String,
    /** The whole one, also if this line shows only a part of it. */
    val item: ChatItem,
    /** The space above it. */
    val gap: Gap,
    /** Null if the line shows all of the item, as nearly all do. */
    val part: SaidPart? = null,
    val notes: List<Turning.Change> = emptyList(),
) {
    /**
     * A list uses a line that left the screen again for another one of the same kind. With another space above it, it
     * would go on telling a screen reader its old place.
     */
    val kind: Any get() = item::class to gap

    /** The answer began in a line above. */
    val isFurther: Boolean get() = part != null && part.number > 0
}

/** What one line of the list draws of a long answer. */
@Immutable
internal data class SaidPart(
    /** Counts from 0. */
    val number: Int,
    /** The answer with only the blocks of this part. */
    val said: Said,
    val cutLists: List<CutList>,
)

/**
 * The lines that show this item, below a space of [gap]. There is one, or several for a long answer, so that only what
 * is near the screen is laid out.
 */
internal fun ChatItem.lines(
    key: String,
    gap: Gap,
): List<ShownLine> {
    val whole = listOf(ShownLine(key, this, gap))
    if (this !is Said) return whole
    val parts = blocks.parts()
    if (parts.size < 2) return whole
    return parts.mapIndexed { number, part ->
        val said = SaidPart(number, copy(blocks = part.blocks), part.cutLists)
        if (number == 0) ShownLine(key, this, gap, said) else ShownLine("$key part $number", this, part.gap, said)
    }
}

/**
 * A part ends before the next block once it has [ENOUGH], and before the next entry of a list once it has [MOST]. This
 * looks only at what stands above, so all parts but the last stay the same while an answer grows.
 */
private fun List<Block>.parts(): List<Part> {
    val parts = mutableListOf(Part(Gap.Blocks))
    for (block in this) {
        if (parts.last().size >= ENOUGH) parts += Part(Gap.Blocks)
        if (block is Block.Items) {
            parts.addList(block)
        } else {
            parts.last().blocks += block
            parts.last().size += block.size
        }
    }
    return parts
}

private fun MutableList<Part>.addList(list: Block.Items) {
    val hasBoxes = list.hasBoxes
    val longest = list.first?.let { it + list.items.size - 1L }
    var start = 0

    fun addUntil(end: Int) {
        val here = Block.Items(list.items.subList(start, end), list.first?.plus(start))
        last().blocks += here
        if (here.items.size < list.items.size) last().cutLists += CutList(here, longest, hasBoxes)
        start = end
    }
    list.items.forEachIndexed { index, item ->
        if (last().size >= MOST) {
            addUntil(index)
            this += Part(if (hasBoxes) Gap.TickedEntries else Gap.Entries)
        }
        last().size += item.size
    }
    addUntil(list.items.size)
}

/** A part while it is put together. */
private class Part(
    val gap: Gap,
) {
    var size = 0
    val blocks = mutableListOf<Block>()
    val cutLists = mutableListOf<CutList>()
}

/** How many blocks and entries it consists of. */
private val Block.size: Int
    get() =
        when (this) {
            is Block.Items -> items.sumOf { it.size }
            is Block.Quote -> blocks.sumOf { it.size }
            else -> 1
        }

private val Item.size: Int get() = maxOf(1, blocks.sumOf { it.size })

private const val ENOUGH = 20
private const val MOST = 40
