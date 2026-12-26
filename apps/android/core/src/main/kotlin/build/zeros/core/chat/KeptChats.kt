package build.zeros.core.chat

import build.zeros.core.Placement
import build.zeros.core.auth.AccountKey
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * What the phone keeps of an account's sessions: those of active workspaces that the account can see. Saving and erasing
 * go one after the other, so an answer that comes late never brings back what was erased.
 */
internal class KeptChats(
    private val account: AccountKey,
    private val saved: SavedChats,
    private val scope: CoroutineScope,
) {
    private val lane = Mutex()

    /** The active workspaces, for each organization whose list was read. */
    private val active = mutableMapOf<String, Set<String>>()

    /** The access to them ended. */
    private val ended = mutableSetOf<String>()

    suspend fun transcript(chat: ChatAddress): Transcript? = saved.transcript(account, chat)

    /** False when nothing was saved, so the copy is still the one before. */
    suspend fun save(
        chat: ChatAddress,
        transcript: Transcript,
        last: Transcript?,
    ): Boolean = lane.withLock { chat.isKept && saved.save(account, chat, transcript, last) }

    suspend fun erase(chat: ChatAddress): Unit = lane.withLock { saved.erase(account, chat) }

    fun keepOnly(
        organizationId: String,
        workspaceIds: Set<String>,
    ) {
        ended -= workspaceIds
        active[organizationId] = workspaceIds
        scope.launch { lane.withLock { saved.eraseOthers(account, organizationId, Placement.Cloud, workspaceIds) } }
    }

    fun remove(workspaceId: String) {
        ended += workspaceId
        scope.launch { lane.withLock { saved.eraseWorkspace(account, Placement.Cloud, workspaceId) } }
    }

    private val ChatAddress.isKept: Boolean
        get() =
            workspace.workspaceId !in ended &&
                active[workspace.organizationId]?.contains(workspace.workspaceId) != false
}
