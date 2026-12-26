package build.zeros.core.live

import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.known
import kotlinx.serialization.Serializable

/**
 * What one socket was asked to follow and what it answered. It only keeps the state: its owner sends the requests and
 * reads the frames.
 */
internal class FollowedWorkspaces {
    private class Turn(
        val revision: Long,
        val state: LiveState?,
    )

    private class Workspace(
        val request: String,
    ) {
        /** Everything about its sessions is known: the ones that aren't here are idle. */
        var isComplete = false
        var isUnnamed = false
        var isNamed = false
        val turns = mutableMapOf<String, Turn>()

        fun add(
            chatId: String,
            revision: Long,
            state: ServerValue<LiveState>,
        ) {
            if (revision > (turns[chatId]?.revision ?: -1)) turns[chatId] = Turn(revision, state.known)
        }

        fun busy(): Map<String, LiveState> =
            buildMap {
                for ((chat, turn) in turns) {
                    if (turn.state != null && turn.state != LiveState.Idle) put(chat, turn.state)
                }
            }
    }

    @Serializable
    private class Request(
        val type: String,
        val id: String,
        val workspaces: List<String>,
        val live: Boolean?,
    )

    private val workspaces = mutableMapOf<String, Workspace>()

    /** Turned down or taken away. Another set of workspaces may ask for them again. */
    private val refused = mutableSetOf<String>()
    private var wanted = emptySet<String>()
    private var requests = 0
    private var isLive = false
    private var offersLive = false

    fun ready(frame: StreamFrame.Ready) {
        isLive = frame.state == "live"
        offersLive = AccountStream.LIVE in frame.features.orEmpty()
    }

    /** The server's news may be incomplete from now on, or starts over and then follows nothing. */
    fun state(frame: StreamFrame.State) {
        isLive = frame.state != "paused"
        if (frame.state == "resync") {
            workspaces.clear()
            refused.clear()
        }
    }

    /** The requests that change what is followed to [ids]. */
    fun follow(ids: Set<String>): List<String> {
        if (ids != wanted) refused.clear()
        wanted = ids
        val ended = workspaces.keys - ids
        workspaces -= ended
        val stop = ended.chunked(AccountStream.MAX_IDS) { request("unsubscribe", it.toList()) }
        val start =
            (ids - workspaces.keys - refused).chunked(AccountStream.MAX_IDS) { batch ->
                val text = request("subscribe", batch.toList(), live = true.takeIf { offersLive })
                batch.forEach { workspaces[it] = Workspace("$requests") }
                text
            }
        return stop + start
    }

    private fun request(
        type: String,
        ids: List<String>,
        live: Boolean? = null,
    ): String = WireJson.encodeToString(Request(type, "${++requests}", ids, live))

    /** Returns how far the sessions it names are. */
    fun answer(frame: StreamFrame.Subscribed): List<LiveNotice.ChatsChanged> {
        val notices = mutableListOf<LiveNotice.ChatsChanged>()
        for (answer in frame.workspaces) {
            val workspace = workspaces[answer.workspaceId.lowercase()]?.takeIf { it.request == frame.id } ?: continue
            if (answer.history) {
                val revisions = answer.chats?.associate { it.chatId to it.revision }
                notices += LiveNotice.ChatsChanged(answer.workspaceId, revisions)
            }
            workspace.isNamed = true
            val chats = answer.chats.takeIf { answer.receipts }
            if (chats == null) workspace.isUnnamed = true
            for (chat in chats.orEmpty()) chat.live?.let { workspace.add(chat.chatId, it.revision, it.state) }
        }
        if (frame.more) return notices
        for (workspace in workspaces.values) {
            if (workspace.request == frame.id) workspace.isComplete = workspace.isNamed && !workspace.isUnnamed
        }
        frame.refused.forEach(::remove)
        return notices
    }

    fun live(frame: StreamFrame.Live) {
        workspaces[frame.workspaceId.lowercase()]?.add(frame.chatId, frame.revision, frame.state)
    }

    fun remove(workspaceId: String) {
        val id = workspaceId.lowercase()
        workspaces -= id
        refused += id
    }

    /**
     * The sessions that aren't idle, for every workspace the server has said everything about. A state this app doesn't
     * know leaves its whole workspace out, or the session would look idle.
     */
    fun turns(): Map<String, Map<String, LiveState>> {
        if (!isLive || !offersLive) return emptyMap()
        return buildMap {
            for ((id, workspace) in workspaces) {
                if (!workspace.isComplete || workspace.turns.values.any { it.state == null }) continue
                put(id, workspace.busy())
            }
        }
    }
}
