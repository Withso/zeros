package build.zeros.android.cloud

import build.zeros.core.Placement
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.send.SavedSendQueue
import build.zeros.core.send.SavedSends
import build.zeros.core.send.SendQueueChange
import kotlinx.coroutines.awaitCancellation

/** The messages that wait on the phone, in memory. */
internal class SampleSends(
    private val store: SampleStore,
) : SavedSends {
    private val queues = mutableMapOf<ChatAddress, SavedSendQueue>()

    /** Nothing more can be saved. */
    var isFull = false

    /** Nothing gets saved, and nobody hears why. */
    var isStuck = false

    override suspend fun sendQueue(
        account: AccountKey,
        chat: ChatAddress,
    ): SavedSendQueue? = queues[chat]?.let { SavedSendQueue(it.head, it.messages, store.drafts(account)[chat]) }

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        change: SendQueueChange,
    ): Boolean {
        if (isStuck) awaitCancellation()
        if (isFull) return false
        change.submitted?.let { store.replace(chat, it.rest) }
        change.moved?.let { store.replace(chat.copy(chatId = it.chatId), it.text) }
        val head = change.head
        val messages = queues[chat]?.messages.orEmpty() - change.gone + change.messages
        if (head == null) queues -= chat else queues[chat] = SavedSendQueue(head, messages)
        change.moved?.onStored?.invoke()
        return true
    }

    override suspend fun chatsWithSends(
        account: AccountKey,
        organizationId: String,
    ): List<ChatAddress> = queues.keys.filter { it.workspace.organizationId == organizationId }

    override suspend fun messages(account: AccountKey): List<String> = queues.values.flatMap { it.messages.values }

    override suspend fun eraseSends(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ) {
        queues.keys.removeAll { it.workspace.placement == placement && it.workspace.workspaceId == workspaceId }
    }
}
