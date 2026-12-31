package build.zeros.core.composer

import java.time.LocalTime

public data class Added(
    val draft: Draft,
    /** How many didn't fit into the message any more. */
    val leftOut: Int,
)

/** A tile and its place, so it can come back after it was taken away. */
public data class Placed(
    val tile: Tile,
    val index: Int,
)

public data class Sent(
    val message: Draft,
    /** What stays in the field: the tiles that can't go. */
    val rest: Draft,
)

/** What Send can do with a draft. */
public enum class SendState {
    /** There is nothing to send. */
    Empty,

    /** An upload failed. Send waits until a person tries it again or takes it away. */
    Blocked,

    /** Something is still on its way. The message goes by itself once it is there. */
    Waiting,
    Ready,
}

public val Draft.sendState: SendState
    get() {
        val states = tiles.map { it.state }.filterNot { it.isFaulty }
        return when {
            words.isBlank && states.isEmpty() -> SendState.Empty
            TileState.Failed in states -> SendState.Blocked
            states.any { it !is TileState.Ready } -> SendState.Waiting
            else -> SendState.Ready
        }
    }

/** In their order, behind the ones that are there. A tile that is there already is not added again. */
public fun Draft.add(added: List<Tile>): Added {
    val ids = tiles.mapTo(mutableSetOf()) { it.id }
    val all = (tiles + added.filter { ids.add(it.id) }.map { it.checked() }).uniqueChats()
    val kept = all.take(AttachmentPolicy.MAX_COUNT)
    return Added(copy(tiles = kept), leftOut = all.size - kept.size)
}

/** Keep the first position and tile id, but take the most recent name of the same conversation. */
internal fun List<Tile>.uniqueChats(): List<Tile> {
    if (none { it.content is TileContent.Chat }) return this
    val positions = mutableMapOf<Pair<String, String>, Int>()
    return buildList {
        for (tile in this@uniqueChats) {
            val chat = tile.content as? TileContent.Chat
            val index = chat?.let { positions.getOrPut(it.workspaceId to it.chatId) { size } }
            if (index == null || index == size) add(tile) else this[index] = this[index].copy(content = tile.content)
        }
    }
}

public fun Draft.add(vararg added: Tile): Added = add(added.asList())

/** Null when no tile has this [id]. */
public fun Draft.find(id: String): Placed? =
    tiles.withIndex().firstOrNull { it.value.id == id }?.let { Placed(it.value, it.index) }

public fun Draft.remove(id: String): Draft = copy(tiles = tiles.filterNot { it.id == id })

/** Others in the place of a tile, as far as there is room. Nothing happens once the tile is gone. */
public fun Draft.replace(
    id: String,
    others: List<Tile>,
): Draft {
    val index = find(id)?.index ?: return this
    val room = AttachmentPolicy.MAX_COUNT - tiles.size + 1
    val new = others.take(room).map { it.checked() }
    return copy(tiles = tiles.take(index) + new + tiles.drop(index + 1))
}

/** A saved comment can reappear during restore or Undo with another tile id. */
internal fun TileContent.Comment.matches(other: TileContent): Boolean =
    other is TileContent.Comment && id == other.id && source?.number == other.source?.number &&
        source?.repository.equals(other.source?.repository, ignoreCase = true)

/** Decide on the draft passed in, since a change can run again after reading the saved field. */
public fun Draft.withComment(tile: Tile): Added {
    val comment = tile.content as TileContent.Comment
    val earlier = tiles.firstOrNull { comment.matches(it.content) } ?: return add(tile)
    return Added(replace(earlier.id, listOf(earlier.copy(content = comment))), 0)
}

private fun TileContent.Chat.matches(other: TileContent): Boolean =
    other is TileContent.Chat && workspaceId == other.workspaceId && chatId == other.chatId

/** Takes back a [remove]. */
public fun Draft.putBack(taken: Placed): Draft {
    if (tiles.size >= AttachmentPolicy.MAX_COUNT || find(taken.tile.id) != null) return this
    val chat = taken.tile.content as? TileContent.Chat
    if (chat != null && tiles.any { chat.matches(it.content) }) return this
    val comment = taken.tile.content as? TileContent.Comment
    if (comment != null && tiles.any { comment.matches(it.content) }) return this
    return copy(tiles = tiles.toMutableList().apply { add(minOf(taken.index, size), taken.tile) })
}

/** To the place where [index] is counted without the tile itself. */
public fun Draft.move(
    id: String,
    index: Int,
): Draft {
    val tile = find(id)?.tile ?: return this
    val others = tiles - tile
    return copy(tiles = others.toMutableList().apply { add(index.coerceIn(0, size), tile) })
}

public fun Draft.send(): Sent {
    val (faulty, good) = tiles.uniqueChats().partition { it.state.isFaulty }
    return Sent(message = copy(tiles = good, wokeAtMillis = null, newChatFrom = null), rest = Draft(tiles = faulty))
}

/** With the news of uploads, by the id of each tile. */
public fun Draft.updated(states: Map<String, TileState>): Draft {
    if (tiles.all { it.state == (states[it.id] ?: it.state) }) return this
    return copy(tiles = tiles.map { tile -> states[tile.id]?.let { tile.copy(state = it) } ?: tile })
}

/** The tile for pasted text that is too long for a sentence. Null for a shorter one, which goes to the cursor. */
public fun pastedTile(
    text: String,
    id: String,
    time: LocalTime,
): Tile? {
    if (!AttachmentPolicy.isTooLongToPaste(text)) return null
    val stamp = listOf(time.hour, time.minute, time.second).joinToString(".") { "$it".padStart(2, '0') }
    return Tile(id, TileContent.PastedText(text, "Pasted text $stamp.txt"))
}

/** Only files and pasted text have to get to the workspace. */
internal val TileContent.isUploaded: Boolean
    get() = this is TileContent.File || this is TileContent.PastedText

private fun Tile.checked(): Tile {
    if (state.isFaulty) return this
    val file = content as? TileContent.File
    val fault = file?.let { AttachmentPolicy.fault(it.name, it.mimeType, it.size) }
    return copy(state = fault ?: if (content.isUploaded) state else TileState.Ready())
}
