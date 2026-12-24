package build.zeros.core.home

import build.zeros.core.live.LiveState
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** What a workspace is at, in the three groups of the Mac's sidebar and in their order. */
@Serializable
public enum class AgentStatus {
    @SerialName("needsYou")
    NeedsYou,

    @SerialName("working")
    Working,

    @SerialName("idle")
    Idle,
    ;

    internal companion object {
        fun of(
            hasFailed: Boolean,
            chats: Collection<LiveState>,
            isUnread: Boolean,
        ): AgentStatus =
            when {
                hasFailed || LiveState.Waiting in chats -> NeedsYou
                LiveState.Working in chats -> Working
                isUnread -> NeedsYou
                else -> Idle
            }
    }
}

/**
 * The workspaces whose agent finished while nobody looked, until they are opened. The sessions at work are kept beside
 * them, so one that finished while the app heard nothing counts once its workspace is heard of again.
 */
@Serializable
internal data class UnreadWorkspaces(
    private val atWork: Map<String, Set<String>> = emptyMap(),
    /** The oldest first. */
    private val unread: List<String> = emptyList(),
) {
    operator fun contains(workspaceId: String): Boolean = workspaceId in unread

    /** [chats] are all sessions of the workspace that aren't idle. */
    fun heard(
        workspaceId: String,
        chats: Map<String, LiveState>,
        isOpen: Boolean,
    ): UnreadWorkspaces {
        val before = atWork[workspaceId].orEmpty()
        // A turn that waits for an answer hasn't finished, and neither has one with a message in the queue behind it.
        val now =
            chats.filterValues { it == LiveState.Working || it == LiveState.Waiting }.keys +
                before.filter { chats[it] == LiveState.Queued }
        val heard = copy(atWork = if (now.isEmpty()) atWork - workspaceId else atWork + (workspaceId to now))
        return when {
            isOpen -> heard.read(workspaceId)

            // What Stop ends isn't finished.
            (before - now).any { chats[it] != LiveState.Stopping } -> heard.add(workspaceId)

            else -> heard
        }
    }

    fun read(workspaceId: String): UnreadWorkspaces = copy(unread = unread - workspaceId)

    fun forget(workspaceId: String): UnreadWorkspaces = copy(atWork = atWork - workspaceId).read(workspaceId)

    private fun add(workspaceId: String) = copy(unread = (unread - workspaceId + workspaceId).takeLast(MAX))

    /** What an earlier start of the app saved, with everything this one has [heard] since on top. */
    fun after(
        saved: UnreadWorkspaces,
        heard: Map<String, Map<String, LiveState>>,
        openId: String?,
    ): UnreadWorkspaces {
        var all = unread.fold(saved) { all, id -> all.add(id) }
        for ((id, chats) in heard) all = all.heard(id, chats, isOpen = id == openId)
        return if (openId == null) all else all.read(openId)
    }

    internal companion object {
        /** As on the Mac. */
        const val MAX = 256
    }
}
