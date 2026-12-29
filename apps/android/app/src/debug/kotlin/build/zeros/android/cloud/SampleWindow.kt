package build.zeros.android.cloud

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID
import kotlin.math.ceil
import kotlin.math.floor

/** The worker numbers edits across the workspace but remembers the last number for each chat. */
internal class SampleFeed {
    val epoch = UUID.randomUUID().toString()
    private var sequence = 0L
    var chatSequence = 0L

    private class Edit(
        val chat: SampleChat,
        val number: Long,
        val ids: List<String>,
    )

    private val log = mutableListOf<Edit>()

    fun removed(chat: SampleChat): Long {
        log.removeAll { it.chat === chat }
        return ++sequence
    }

    fun changed(
        chat: SampleChat,
        messages: Array<out SampleMessage>,
    ): Long {
        val number = ++sequence
        if (messages.size > MOST_IN_ONE_EDIT) {
            chat.forgetChangesThrough(number)
            return number
        }
        val ids = messages.map { it.id }
        val last = log.lastOrNull { it.chat === chat }
        if (last?.ids == ids) log.remove(last)
        log += Edit(chat, number, ids)
        var size = log.sumOf { it.ids.size }
        while (size > MOST_REMEMBERED) {
            val old = log.removeAt(0)
            old.chat.forgetChangesThrough(old.number)
            size -= old.ids.size
        }
        return number
    }

    private companion object {
        const val MOST_IN_ONE_EDIT = 1024
        const val MOST_REMEMBERED = 8192
    }
}

/** The workspace writes a row once and may give the server its copy later. */
internal class SampleRow(
    val message: SampleMessage,
    val createdAt: Long,
    val revision: Long,
    var sequence: Long,
    changedAt: Long?,
) {
    private val payload =
        message.payload(createdAt).let {
            if (changedAt == null || ("updatedAt" in it && message.kind != "tool")) {
                it
            } else {
                JsonObject(it + ("updatedAt" to JsonPrimitive(changedAt)))
            }
        }
    val updatedAt = payload.text("updatedAt")?.toLongOrNull() ?: createdAt
    val isFromPerson = message.kind == "text" && payload.text("role") == "user"
    val userText = payload.text("text").takeIf { isFromPerson }
    val beginsTurn = isFromPerson && payload.text("steeredTurnId") == null

    val stored =
        buildJsonObject {
            put("msgId", message.id)
            put("kind", message.kind)
            put("payload", payload.toString())
            if (message.contextFull) put("contextFull", true)
            message.permission?.let { put("permission", it) }
            message.result?.let { put("result", it) }
            put("createdAt", createdAt)
        }
}

/** The latest window may reach further back than requested to include the beginning of its first turn. */
internal class SampleWindow(
    private val rows: List<SampleRow>,
    private val params: JsonObject,
    epoch: String,
    private val sequence: Long = 0,
    private val resetAt: Long = 0,
    private val history: JsonObject? = buildJsonObject { put("revision", 0) },
) {
    private val feed =
        buildJsonObject {
            put("epoch", epoch)
            put("sequence", sequence)
        }
    private val budget =
        params
            .number("maxBytes")
            ?.longOrNull
            ?.takeIf { it in 1..LAST_NUMBER }
            ?.coerceIn(MIN_BYTES.toLong(), Int.MAX_VALUE.toLong())
            ?.toInt()
    private val limit =
        params.number("limit")?.doubleOrNull?.let { if (it < 0) MAX else floor(it).toInt().coerceAtMost(MAX) }
            ?: DEFAULT
    private val from = maxOf(0, rows.size - limit)
    private val start = anchor(maxOf(0, rows.size - MAX)) ?: from
    private val opening = if (start == from) anchor(0)?.let(rows::get) else null

    private fun anchor(first: Int): Int? {
        if (rows.getOrNull(from)?.isFromPerson != false) return null
        val before = from - 1 downTo first
        return before.firstOrNull { rows[it].beginsTurn } ?: before.firstOrNull { rows[it].isFromPerson }
    }

    fun changes(exists: Boolean): JsonObject {
        val epoch = params.requiredString("epoch")
        val after = params.number("after")?.longOrNull
        if (after == null || after !in 0..LAST_NUMBER) {
            throw SampleRefusal(400, "VALIDATION_FAILED", "Invalid message change number.")
        }
        if (!exists || epoch != feed.text("epoch") || after !in resetAt..sequence) return flag("reset")
        if (after == sequence) return flag("unchanged")
        val inside = rows.subList(start, rows.size)
        val result =
            buildJsonObject {
                put("messageFeed", feed)
                put("ids", JsonArray(inside.map { JsonPrimitive(it.message.id) }))
                put("messages", JsonArray(inside.filter { it.sequence > after }.map { it.stored }))
                opening?.let {
                    put("turnOpeningId", it.message.id)
                    if (it.sequence > after) put("turnOpening", it.stored)
                }
            }
        if (result.bytes > minOf(budget ?: Int.MAX_VALUE, MAX_CHANGE_BYTES)) return flag("reset")
        return if (history == null) result else JsonObject(result + ("historyState" to history))
    }

    private fun flag(name: String) =
        buildJsonObject {
            put("messageFeed", feed)
            put(name, true)
            if (history != null) put("historyState", history)
        }

    fun window(): JsonObject {
        val before = params.number("before")?.doubleOrNull
        val older = before != null && before != 0.0
        val end = if (older) (ceil(checkNotNull(before)) - 1).toInt().coerceIn(0, rows.size) else rows.size
        val first = if (older) maxOf(0, end - limit) else start
        val extra =
            buildJsonObject {
                if (history != null) put("historyState", history)
                if (before == null) put("messageFeed", feed)
            }
        val position =
            buildJsonObject {
                put("epoch", feed.text("epoch"))
                put("after", sequence)
            }

        fun cursor(end: Long) =
            buildJsonObject {
                put("start", first)
                put("end", end)
                position.forEach { (name, value) -> put(name, value) }
            }
        val room = (budget ?: Int.MAX_VALUE) - extra.bytes
        var size =
            buildJsonObject {
                put("messages", JsonArray(emptyList()))
                put("continuation", cursor(LAST_NUMBER))
                put("at", position)
            }.bytes
        val turn = opening?.takeUnless { older }?.let { if (it.stored.bytes > room / 2) it.stub else it.stored }
        if (turn != null) size += turn.bytes + OPENING_COST
        val messages = mutableListOf<JsonObject>()
        for (index in end - 1 downTo first) {
            val row = rows[index]
            val item = if (row.stored.bytes + 1 > room - RESERVE) row.stub else row.stored
            size += item.bytes + 1
            if (size > room && (messages.isNotEmpty() || turn != null)) break
            messages += item
        }
        return buildJsonObject {
            put("messages", JsonArray(messages.asReversed()))
            if (turn != null) put("turnOpening", turn)
            val positionOfFirst = end - messages.size
            if (positionOfFirst > first) put("continuation", cursor(positionOfFirst.toLong()))
            if ((messages + listOfNotNull(turn)).any { "payloadLength" in it }) put("at", position)
            extra.forEach { (name, value) -> put(name, value) }
        }
    }

    private val SampleRow.stub get() =
        buildJsonObject {
            put("msgId", message.id)
            put("kind", message.kind)
            put("createdAt", createdAt)
            put("payload", "")
            put("payloadLength", stored.text("payload")!!.length)
        }

    private val JsonObject.bytes get() = toString().encodeToByteArray().size

    private fun JsonObject.number(key: String) = (get(key) as? JsonPrimitive)?.takeUnless { it.isString }

    private companion object {
        const val MAX = 1_000
        const val DEFAULT = 200
        const val MAX_CHANGE_BYTES = 16 * 1024 * 1024 - 64 * 1024
        const val MIN_BYTES = 64 * 1024
        const val RESERVE = 1024
        const val OPENING_COST = 16
        const val LAST_NUMBER = 9_007_199_254_740_991L
    }
}

internal fun JsonObject.requiredString(key: String): String {
    val text = (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content
    if (text.isNullOrEmpty() || text.length > 4096 || '\u0000' in text) {
        throw SampleRefusal(400, "VALIDATION_FAILED", "Invalid $key.")
    }
    return text
}
