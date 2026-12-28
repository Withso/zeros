package build.zeros.core.send

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import build.zeros.core.Placement
import build.zeros.core.Workspace
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.chat.Chats
import build.zeros.core.chat.Transcript
import build.zeros.core.link.CutRequest
import build.zeros.core.live.LiveState
import build.zeros.core.trouble.Trouble
import build.zeros.core.trouble.TroubleFacts
import build.zeros.core.trouble.TurnRecord
import build.zeros.core.trouble.trouble
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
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
    /** Takes a message of a session and all after it out of it, and ends what runs there. Throws [CloudFailure]. */
    private val takeOut: suspend (
        ChatAddress,
        messageId: String,
        history: CutRequest,
        check: suspend (guarded: Boolean) -> Boolean,
    ) -> Boolean,
    private val sends: Boolean,
    private val chats: Chats,
    private val isOnline: StateFlow<Boolean>,
    private val live: (ChatAddress) -> Flow<LiveState?>,
    private val workspace: (workspaceId: String) -> Flow<Workspace?>,
    private val scope: CoroutineScope,
    private val clock: Clock,
    /** The server has a message now. */
    private val onArrived: (ChatAddress, QueuedMessage) -> Unit = { _, _ -> },
    /** It is in its session for good, or nobody will send it any more. */
    private val onGone: (QueuedMessage) -> Unit = {},
    /** Opens a session if it is closed, and says whether it had to. Throws [CloudFailure] if it stays closed. */
    private val open: suspend (ChatAddress) -> Boolean = { false },
    private val stillOpen: suspend (ChatAddress) -> Boolean = { true },
) {
    private val foreground = MutableStateFlow<Any?>(null)

    /** Every return to the app and every clock change starts a fresh wait. */
    public fun visible(shown: Boolean) {
        foreground.value = if (shown) Any() else null
    }

    private val opened = HashMap<ChatAddress, ChatSender>()
    private val lane = Mutex()
    private val mutableUnsent = MutableStateFlow(emptySet<ChatAddress>())

    private val mutableRecoveries = MutableStateFlow(emptyMap<ChatAddress, QueuedMessage>())

    /** One at a time per chat, including refusals saved by an earlier launch. */
    public val recoveries: StateFlow<Map<ChatAddress, QueuedMessage>> = mutableRecoveries.asStateFlow()

    internal fun deleted(chat: ChatAddress) {
        synchronized(opened) { opened[chat] }?.deleted()
    }

    /** The sessions with something that only this phone has. */
    public val unsent: StateFlow<Set<ChatAddress>> = mutableUnsent.asStateFlow()

    /** Reads nothing of a workspace that is being erased. */
    private val lasting =
        object : SavedSends by saved {
            override suspend fun sendQueue(
                account: AccountKey,
                chat: ChatAddress,
            ): SavedSendQueue? = lane.withLock { saved.sendQueue(account, chat) }
        }

    private val restoring =
        scope.launch {
            val senders = waiting().associateWith { open(it.workspace.workspaceId, it.chatId) }
            for ((chat, sender) in senders) {
                sender.restored()
                note(chat, sender.state.value.isUnsent)
            }
        }

    /** From here on [unsent] has what earlier starts of the app left. */
    public suspend fun restored(): Unit = restoring.join()

    private fun note(
        chat: ChatAddress,
        isUnsent: Boolean,
    ): Unit = mutableUnsent.update { if (isUnsent) it + chat else it - chat }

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
                open = { open(address) },
                stillOpen = { stillOpen(address) },
                foreground = foreground,
                currentLimit = { machine -> currentLimit(address, machine) },
                transcript = { transcript(address) },
                lastSeen = {
                    chats
                        .open(workspaceId, address.chatId)
                        .state.value.transcript
                        ?.let(TurnRecord::latest)
                },
                refreshChat = { chats.open(address.workspace.workspaceId, address.chatId).refresh() },
            )
        val arrived = { message: QueuedMessage -> onArrived(address, message) }
        val sender =
            ChatSender(
                chat = address,
                account = account,
                client = client,
                saved = lasting,
                signs = signs,
                files = files,
                takeOut = { id, history, check -> takeOut(address, id, history, check) },
                sends = sends,
                scope = scope,
                clock = clock,
                onArrived = arrived,
                onGone = onGone,
            )
        scope.launch {
            sender.state
                .map { state ->
                    val waiting =
                        state.rows.filter {
                            it.message.isHere && it.message.problem == SendProblem.SessionDeleted
                        }
                    val next = waiting.find { it.message.id == state.editing } ?: waiting.firstOrNull()
                    state.isUnsent to next?.message
                }.distinctUntilChanged()
                .collect { (unsent, next) ->
                    note(address, unsent)
                    mutableRecoveries.update { if (next == null) it - address else it + (address to next) }
                }
        }
        return sender
    }

    /** Use a fresh transcript even if this session has no screen. */
    private suspend fun currentLimit(
        address: ChatAddress,
        workspace: Workspace,
    ): Trouble.UsageLimit? {
        val transcript = transcript(address) ?: return null
        return trouble(TroubleFacts(account.accountId, transcript, workspace = workspace)) as? Trouble.UsageLimit
    }

    private suspend fun transcript(address: ChatAddress): Transcript? {
        val chat = chats.open(address.workspace.workspaceId, address.chatId)
        chat.refresh()
        val state = chat.state.value
        state.failure?.let { throw it }
        return state.transcript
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
        mutableRecoveries.update { it - ended.keys }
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
