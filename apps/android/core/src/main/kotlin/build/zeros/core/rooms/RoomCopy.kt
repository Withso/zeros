package build.zeros.core.rooms

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.chat.ChatSummary
import build.zeros.core.composer.AgentChoice
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient

/** What a later start of the app shows before the server answers. */
@Serializable
internal data class RoomCopy(
    /** Null where words were written before the first list was here. */
    val chats: List<ChatSummary>?,
    val lines: Map<String, RoomLine>,
    val drafts: Map<String, RoomDraft>,
    /** The session that was on screen. */
    val currentId: String?,
) {
    companion object {
        /** It is kept under, for each workspace. */
        const val NAME = "rooms"
    }
}

/** A session that exists only on this phone. */
@Serializable
internal data class RoomDraft(
    /** In milliseconds. */
    val startedAt: Long,
    val title: String? = null,
    /** Words are waiting in it, so it stays when the person looks at another one. */
    val hasWords: Boolean = false,
    /** After restart the server may already know this draft's ID. */
    @Transient val createdHere: Boolean = false,
)

/** Enough to reopen the previous field while the list is being restored. No messages or draft words. */
@Serializable
internal class ReturnRoom(
    val id: String,
    val title: String?,
    val isClosed: Boolean,
    val isNew: Boolean,
    val agent: ServerValue<AgentId>?,
    val last: AgentChoice?,
) {
    fun room(): Room = Room(id, title, isClosed = isClosed, isNew = isNew, agent = agent, last = last)
}

public fun Room.bookmark(): String = WireJson.encodeToString(ReturnRoom(id, title, isClosed, isNew, agent, last))
