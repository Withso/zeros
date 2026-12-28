package build.zeros.core.chat

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.link.LinkProtocol
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.request
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

@Serializable
internal data class MessageFeed(
    val epoch: String,
    val sequence: Long,
)

/** Unlike the history server, the worker sends no absolute position for a message. */
@Serializable
internal class WindowRow(
    @SerialName("msgId")
    val id: String,
    val kind: String,
    val payload: String,
    val createdAt: Long,
    val payloadLength: Long?,
    val permission: JsonObject? = null,
    val result: JsonObject? = null,
    val contextFull: Boolean? = null,
) {
    fun message(index: Int) = Message(index, id, kind, payload, createdAt, permission, result, contextFull)

    fun asOpening() = TurnOpening(id, kind, payload, createdAt, contextFull)
}

/** The running workspace numbers changes independently of the history server. */
internal class MessageWindow(
    val rows: List<WindowRow>,
    val opening: WindowRow?,
    val feed: MessageFeed,
    val historyState: HistoryState?,
    val limit: Int,
    val userRevision: Long? = null,
) {
    val size: Long get() = rows.sumOf { it.payload.length.toLong() } + (opening?.payload?.length ?: 0)

    internal companion object {
        const val LIMIT = 40
    }
}

@Serializable
private class WindowReply(
    val messageFeed: MessageFeed,
    val userRevision: Long? = null,
    val historyState: HistoryState?,
    val messages: List<WindowRow>?,
    val turnOpening: WindowRow?,
    val turnOpeningId: String?,
    val ids: List<String>?,
    val unchanged: Boolean = false,
    val reset: Boolean = false,
    val continuation: JsonObject?,
    val at: JsonObject?,
) {
    val isPartial get() =
        continuation != null || at != null ||
            turnOpening?.payloadLength != null || messages?.any { it.payloadLength != null } == true

    fun window(
        previous: MessageWindow?,
        limit: Int,
    ): MessageWindow? {
        val feed = messageFeed
        if (reset || isPartial || feed.epoch.isBlank() || feed.sequence < 0) return null
        if (turnOpening?.id?.isBlank() == true || messages?.any { it.id.isBlank() } == true) return null
        if (previous == null) {
            if (messages == null || ids != null || unchanged || turnOpeningId != null) return null
            if (messages.distinctBy { it.id }.size != messages.size ||
                messages.any { it.id == turnOpening?.id }
            ) {
                return null
            }
            return MessageWindow(messages, turnOpening, feed, historyState, limit, userRevision)
        }
        if (previous.feed.epoch != feed.epoch || previous.feed.sequence > feed.sequence ||
            historyState != previous.historyState
        ) {
            return null
        }
        if (unchanged) return previous.takeIf { feed == it.feed && ids == null && messages == null }
        if (ids == null || messages == null) return null
        val wanted = ids.toSet()
        if (ids.size != wanted.size || turnOpeningId in wanted || messages.any { it.id !in wanted }) return null
        if (messages.distinctBy { it.id }.size != messages.size) return null
        val known = previous.rows.associateByTo(HashMap()) { it.id }
        previous.opening?.let { known[it.id] = it }
        for (row in messages) known[row.id] = row
        val rows = ids.map { known[it] ?: return null }
        if (turnOpening != null && turnOpening.id != turnOpeningId) return null
        val opening = turnOpeningId?.let { turnOpening ?: known[it] ?: return null }
        return MessageWindow(rows, opening, feed, historyState, limit, userRevision)
    }
}

/** A turn can extend a request for forty rows to a thousand. Bound the encoded result too, leaving room for the envelope. */
internal suspend fun WorkspaceLink.newest(
    chatId: String,
    previous: MessageWindow?,
): MessageWindow? {
    suspend fun read(
        limit: Int,
        since: MessageWindow? = null,
    ): WindowReply? {
        val params =
            buildJsonObject {
                put("chatId", chatId)
                put("limit", limit)
                put("maxBytes", LinkProtocol.LARGEST_FRAME - ENVELOPE)
                if (since != null) {
                    put("epoch", since.feed.epoch)
                    put("after", since.feed.sequence)
                }
            }
        val result: JsonElement =
            try {
                request(if (since == null) LinkProtocol.WINDOW else LinkProtocol.CHANGES, params)
            } catch (failure: CloudFailure) {
                if (failure.reason == CloudFailure.Reason.Unreadable || failure.code == "too_large") return null
                throw failure
            }
        return try {
            WireJson.decodeFromJsonElement(WindowReply.serializer(), result)
        } catch (_: SerializationException) {
            null
        }
    }
    if (previous != null) {
        read(previous.limit, previous)?.window(previous, previous.limit)?.let { return it }
    }
    val full = read(MessageWindow.LIMIT)
    if (full != null && !full.isPartial) return full.window(null, MessageWindow.LIMIT)
    // "at" names empty stubs for oversized rows. They must never reach the transcript.
    return read(1)?.window(null, 1)
}

private const val ENVELOPE = 8192
