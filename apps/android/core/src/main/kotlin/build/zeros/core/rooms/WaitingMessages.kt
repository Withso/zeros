package build.zeros.core.rooms

import build.zeros.core.chat.ChatAddress
import build.zeros.core.send.Cleared

/** What the person sent in a session and this phone still has. */
internal interface WaitingMessages {
    /** Withdraw pending submissions without cancelling their files. True for an unsent draft. */
    fun withdrawSend(chat: ChatAddress): Boolean = false

    fun deleted(chat: ChatAddress) {}

    /** How many there are that the server doesn't have. */
    suspend fun count(chat: ChatAddress): Int

    /** False if the deletion or its undo could not be saved. */
    suspend fun hold(
        chat: ChatAddress,
        isHeld: Boolean,
    ): Boolean

    /** Deletes it for good. What is on its way can still arrive. */
    suspend fun clear(chat: ChatAddress): Cleared

    /** It stays, and goes once the person says so, or writes again. False if it was so already, or nothing waits. */
    suspend fun pause(chat: ChatAddress): Boolean

    suspend fun resume(chat: ChatAddress)
}
