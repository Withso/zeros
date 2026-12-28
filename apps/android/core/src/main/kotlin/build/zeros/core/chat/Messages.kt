package build.zeros.core.chat

import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Both values come from the same transcript. Streaming into its last row changes neither. */
@Serializable
public data class CutHistory(
    val revision: Long,
    val lastMsgId: String,
    val userRevision: Long = 0,
    val sequence: Long? = null,
    /** While receipts are unavailable, only these messages can establish the starting sequence. */
    val visible: Set<String> = emptySet(),
)

/** Names one session in requests and saved data. */
public data class ChatAddress(
    val workspace: WorkspaceAddress,
    val chatId: String,
)

/** One session of a workspace, as its list names it. */
@Serializable
public data class ChatSummary(
    val id: String,
    /** Empty until the agent or the person named it. */
    val title: String?,
    @SerialName("historyCache")
    val size: ChatSize?,
    /** Closed. It can be opened again. */
    val archived: Boolean? = null,
    /** What it is, where that isn't an ordinary session. */
    val kind: String? = null,
    val agentId: String? = null,
    /** What it ran with last, in the ids of the server. */
    val model: String? = null,
    val effort: String? = null,
    val permissionMode: String? = null,
    /** In milliseconds. */
    val createdAt: Long? = null,
    val updatedAt: Long? = null,
    val closedAt: Long? = null,
    val speed: String? = null,
    val fast: Boolean? = null,
)

/** How far a session was when its list was read. */
@Serializable
public data class ChatSize(
    val revision: Long,
    val messageCount: Int,
)

/** The sessions of a workspace, the one that changed last first. */
@Serializable
public data class ChatList(
    val chats: List<ChatSummary>,
    /** Sessions that someone deleted. */
    @SerialName("chatDeletions")
    val deleted: List<String>,
)

/** One entry of a session: what a person wrote, or anything an agent said or did. */
@Serializable
public data class Message(
    /** Its place in the session, from 0. */
    val index: Int,
    @SerialName("msgId")
    val id: String,
    val kind: String,
    /** JSON whose fields depend on [kind]. */
    val payload: String,
    /** In milliseconds. */
    val createdAt: Long,
    /** Negotiated history evidence stays separate from the provider payload. */
    val permission: JsonObject? = null,
    val result: JsonObject? = null,
    val contextFull: Boolean? = null,
)

internal val Message.isByPerson: Boolean get() = byPerson != null

/** Another one of a person can also join a turn that goes on. */
internal val Message.beginsTurn: Boolean
    get() = byPerson?.let { it["steeredTurnId"] ?: JsonNull } == JsonNull

private val Message.byPerson: JsonObject?
    get() {
        if (kind != "text") return null
        val saved =
            try {
                WireJson.parseToJsonElement(payload) as? JsonObject
            } catch (_: SerializationException) {
                null
            }
        return saved?.takeIf { (it["role"] as? JsonPrimitive)?.content == "user" }
    }

/** What the person wrote to begin a turn, for a page that starts in the middle of that turn. */
@Serializable
public data class TurnOpening(
    @SerialName("msgId")
    val id: String,
    val kind: String,
    val payload: String,
    val createdAt: Long,
    val contextFull: Boolean? = null,
)

/** Where a session was cut. What the person sent before that is no longer part of it. */
@Serializable
public data class HistoryState(
    val revision: Long,
    val beforeEpoch: String?,
)

/** Consecutive messages, in the state of [revision]. [toIndex] is the first one after them. */
@Serializable
internal class MessagePage(
    val revision: Long,
    val messageCount: Int,
    val fromIndex: Int,
    val toIndex: Int,
    val rows: List<Message>,
    val turnOpening: TurnOpening?,
    val historyState: HistoryState?,
) {
    val isWhole: Boolean
        get() =
            fromIndex in 0..toIndex &&
                toIndex <= messageCount &&
                rows.map { it.index } == (fromIndex until toIndex).toList() &&
                rows.distinctBy { it.id }.size == rows.size
}

/** What changed after [fromRevision]. */
@Serializable
internal class MessageChanges(
    /** Too much changed, or messages moved or went, so the session has to be read again. */
    val resync: Boolean,
    val revision: Long,
    val messageCount: Int,
    val fromRevision: Long?,
    val rows: List<Message>?,
    val historyState: HistoryState?,
)

/** What one can ask about the sessions of a workspace. */
@Serializable
internal class HistoryRequest private constructor(
    val op: String,
    val params: Params,
) {
    @Serializable
    class Params(
        val chatId: String?,
        val fromIndex: Int?,
        val toIndex: Int?,
        val revision: Long?,
        val userMessageIds: List<String>? = null,
    )

    companion object {
        /** The most messages the server gives at once. */
        const val PAGE = 500

        val chats: HistoryRequest = HistoryRequest("chats.list", Params(null, null, null, null))

        /** An end behind the last message is no mistake. The page then ends with the last one. */
        fun page(
            chatId: String,
            indices: IntRange,
        ): HistoryRequest = HistoryRequest("messages.range", Params(chatId, indices.first, indices.last + 1, null))

        fun changes(
            chatId: String,
            revision: Long,
        ): HistoryRequest = HistoryRequest("messages.since", Params(chatId, null, null, revision))

        /** Who wrote these messages. Only a shared workspace answers it. */
        fun senders(
            chatId: String,
            messageIds: List<String>,
        ): HistoryRequest = HistoryRequest("messages.senders", Params(chatId, null, null, null, messageIds))
    }
}

@Serializable
internal class HistoryReply<T>(
    val result: T,
    /** Whose history it is, from a server that says so. */
    val workspace: Owner?,
) {
    @Serializable
    class Owner(
        val id: String,
        val organizationId: String,
    )
}

/** Keep server evidence with the revision it describes, outside the provider payload. */
@Serializable
public data class CachedState(
    val revision: Long,
    val beforeEpoch: String?,
    val missing: Boolean = false,
    val evidence: Map<Int, Message> = emptyMap(),
)
