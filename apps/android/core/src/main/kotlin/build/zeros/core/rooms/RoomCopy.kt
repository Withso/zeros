package build.zeros.core.rooms

import build.zeros.core.chat.ChatSummary
import kotlinx.serialization.Serializable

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
)
