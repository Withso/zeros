package build.zeros.core.chat

import build.zeros.core.WorkspaceAddress
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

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
    /** In milliseconds. */
    val createdAt: Long? = null,
    val updatedAt: Long? = null,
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
)

/** What the person wrote to begin a turn, for a page that starts in the middle of that turn. */
@Serializable
public data class TurnOpening(
    @SerialName("msgId")
    val id: String,
    val kind: String,
    val payload: String,
    val createdAt: Long,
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
