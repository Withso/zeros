package build.zeros.core.send

import build.zeros.core.CloudClient
import build.zeros.core.Placement
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Chats
import build.zeros.core.live.LiveState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.IOException
import java.time.Clock
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

/** Sends in the sessions of one organization: the ones that are open, and all in which something still waits. */
public class ChatSenders internal constructor(
    private val account: AccountKey,
    private val organizationId: String,
    private val client: CloudClient,
    private val saved: SavedSends,
    private val files: MessageFiles,
    private val sends: Boolean,
    private val chats: Chats,
    private val isOnline: StateFlow<Boolean>,
    private val live: (ChatAddress) -> Flow<LiveState?>,
    private val workspace: (workspaceId: String) -> Flow<Workspace?>,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    private val opened = HashMap<ChatAddress, ChatSender>()
    private val lane = Mutex()

    /** Reads nothing of a workspace that is being erased. */
    private val lasting =
        object : SavedSends by saved {
            override suspend fun sendQueue(
                account: AccountKey,
                chat: ChatAddress,
            ): SavedSendQueue? = lane.withLock { saved.sendQueue(account, chat) }
        }

    init {
        scope.launch { waiting().forEach { open(it.workspace.workspaceId, it.chatId) } }
    }

    /** Where something waits, as soon as the phone can say it. */
    internal suspend fun waiting(): List<ChatAddress> {
        while (true) {
            try {
                // Nothing is sent anywhere else.
                return saved
                    .chatsWithSends(
                        account,
                        organizationId,
                    ).filter { it.workspace.placement == Placement.Cloud }
            } catch (_: IOException) {
                delay(READ_AGAIN)
            }
        }
    }

    /** Always the same one for a session. */
    public fun open(
        workspaceId: String,
        chatId: String,
    ): ChatSender {
        val address = ChatAddress(WorkspaceAddress(Placement.Cloud, organizationId, workspaceId.lowercase()), chatId)
        return synchronized(opened) { opened.getOrPut(address) { sender(address) } }
    }

    private fun sender(address: ChatAddress): ChatSender {
        val workspaceId = address.workspace.workspaceId
        val signs =
            SendSigns(
                live = live(address).stateIn(scope, SharingStarted.Eagerly, null),
                workspace = workspace(workspaceId).stateIn(scope, SharingStarted.Eagerly, null),
                isOnline = isOnline,
                isInChat = { message -> isInChat(address, message) },
            )
        return ChatSender(address, account, client, lasting, signs, files, sends, scope, clock)
    }

    private suspend fun isInChat(
        address: ChatAddress,
        message: QueuedMessage,
    ): Boolean? {
        val chat = chats.open(address.workspace.workspaceId, address.chatId)
        chat.refresh()
        while (true) {
            val state = chat.state.value
            val transcript = state.transcript?.takeIf { state.failure == null } ?: return null
            if (transcript.opening?.id == message.id || transcript.messages.any { it.id == message.id }) return true
            val first = transcript.messages.firstOrNull()
            // Only what was there before it proves that it isn't further up.
            if (transcript.isComplete || first == null || first.createdAt < message.createdAt - CLOCKS) return false
            chat.loadOlder()
            if (chat.state.value.transcript
                    ?.messages
                    ?.size == transcript.messages.size
            ) {
                return null
            }
        }
    }

    /** It was deleted, or this account can't see it any more. */
    internal fun remove(workspaceId: String) {
        val id = workspaceId.lowercase()
        val ended =
            synchronized(opened) {
                opened.filterKeys { it.workspace.workspaceId == id }.also { opened.keys.removeAll(it.keys) }
            }
        ended.values.forEach { it.end() }
        scope.launch {
            lane.withLock {
                ended.values.forEach { it.lastSaved() }
                saved.eraseSends(account, Placement.Cloud, id)
            }
        }
    }

    private companion object {
        val READ_AGAIN: Duration = 10.seconds

        /** How far the clocks of the phone and the workspace may be apart, in milliseconds. */
        const val CLOCKS = 60 * 60 * 1000L
    }
}
