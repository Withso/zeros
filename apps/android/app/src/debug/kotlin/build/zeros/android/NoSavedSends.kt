package build.zeros.android

import build.zeros.core.Placement
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.send.SavedSendQueue
import build.zeros.core.send.SavedSends
import build.zeros.core.send.SendQueueChange

/** For samples: no message is taken, because one that isn't saved could get lost. */
internal object NoSavedSends : SavedSends {
    override suspend fun sendQueue(
        account: AccountKey,
        chat: ChatAddress,
    ): SavedSendQueue? = null

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        change: SendQueueChange,
    ): Boolean = false

    override suspend fun chatsWithSends(
        account: AccountKey,
        organizationId: String,
    ): List<ChatAddress> = emptyList()

    override suspend fun messages(account: AccountKey): List<String> = emptyList()

    override suspend fun eraseSends(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ): Unit = Unit
}
