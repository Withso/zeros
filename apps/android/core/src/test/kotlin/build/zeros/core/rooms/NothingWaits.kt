package build.zeros.core.rooms

import build.zeros.core.chat.ChatAddress
import build.zeros.core.send.Cleared

/** For tests in which nobody sends anything. */
internal object NothingWaits : WaitingMessages {
    override suspend fun count(chat: ChatAddress) = 0

    override suspend fun hold(
        chat: ChatAddress,
        isHeld: Boolean,
    ) = true

    override suspend fun clear(chat: ChatAddress) = Cleared.All

    override suspend fun pause(chat: ChatAddress) = false

    override suspend fun resume(chat: ChatAddress) = Unit
}
