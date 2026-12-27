package build.zeros.core.above

import build.zeros.core.CloudClient
import build.zeros.core.OrderedSaves
import build.zeros.core.Placement
import build.zeros.core.SavedReads
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Chats
import build.zeros.core.chat.Writers
import build.zeros.core.link.WorkspaceLinks
import build.zeros.core.live.LiveState
import build.zeros.core.send.ChatSenders
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import java.time.Clock

/** The desks of one organization: of the sessions that were opened, and of all in which something still waits. */
internal class ChatDesks(
    private val account: AccountKey,
    private val organizationId: String,
    private val client: CloudClient,
    private val chats: Chats,
    private val writers: Writers,
    private val links: WorkspaceLinks,
    private val senders: ChatSenders,
    private val saved: SavedReads,
    private val saves: OrderedSaves,
    private val live: (ChatAddress) -> Flow<LiveState?>,
    private val workspace: (workspaceId: String) -> Flow<Workspace?>,
    /** Asks the server for one workspace. */
    private val askWorkspace: (workspaceId: String) -> Unit,
    private val isListed: StateFlow<Boolean>,
    private val isOnline: StateFlow<Boolean>,
    private val isCloudOff: StateFlow<Boolean>,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private val opened = HashMap<ChatAddress, ChatDesk>()
    private val putAway = HashMap<String, KeptPutAway>()

    init {
        // A note may wait there for the answer before it.
        scope.launch { senders.waiting().forEach { open(it.workspace.workspaceId, it.chatId) } }
    }

    /** Always the same one for a session. */
    fun open(
        workspaceId: String,
        chatId: String,
    ): ChatDesk {
        val address = ChatAddress(WorkspaceAddress(Placement.Cloud, organizationId, workspaceId.lowercase()), chatId)
        return synchronized(opened) { opened.getOrPut(address) { desk(address) } }
    }

    private fun desk(address: ChatAddress): ChatDesk {
        val id = address.workspace.workspaceId
        val signs =
            DeskSigns(
                live = live(address).stateIn(scope, SharingStarted.Eagerly, null),
                workspace = workspace(id).stateIn(scope, SharingStarted.Eagerly, null),
                isListed = isListed,
                isOnline = isOnline,
                isCloudOff = isCloudOff,
                askWorkspace = { askWorkspace(id) },
            )
        return ChatDesk(
            chat = address,
            viewerId = account.accountId,
            writers = writers,
            sender = senders.open(id, address.chatId),
            openChat = { chats.open(id, address.chatId) },
            link = links.open(id),
            client = client,
            signs = signs,
            putAway = putAway.getOrPut(id) { KeptPutAway(account, address.workspace, saved, saves, scope) },
            accountScope = scope,
            clock = clock,
        )
    }

    /** It was deleted, or this account can't see it any more. */
    fun remove(workspaceId: String) {
        val id = workspaceId.lowercase()
        val ended =
            synchronized(opened) {
                putAway.remove(id)?.erase()
                opened.filterKeys { it.workspace.workspaceId == id }.also { opened.keys.removeAll(it.keys) }
            }
        ended.values.forEach { it.end() }
    }
}
