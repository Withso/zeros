package build.zeros.core.chat

import build.zeros.core.CloudClient
import build.zeros.core.Placement
import build.zeros.core.WorkspaceAddress
import build.zeros.core.live.LiveNotice
import kotlinx.coroutines.CoroutineScope
import java.time.Clock

/** The sessions of one organization that were opened last, so going back to one is instant. */
public class Chats internal constructor(
    private val organizationId: String,
    private val client: CloudClient,
    private val kept: KeptChats,
    private val scope: CoroutineScope,
    private val clock: Clock,
) {
    /** The one that was opened last is at the end. */
    private val opened = LinkedHashMap<ChatAddress, Chat>()

    /** Always the same one for a session that is on screen, because that is among the last ones. */
    public fun open(
        workspaceId: String,
        chatId: String,
    ): Chat =
        synchronized(opened) {
            val address =
                ChatAddress(WorkspaceAddress(Placement.Cloud, organizationId, workspaceId.lowercase()), chatId)
            val chat = opened.remove(address) ?: Chat(address, client, kept, scope, clock)
            opened[address] = chat
            makeRoom(chat)
            chat
        }

    /** What is left behind here is read again from the phone's copy. */
    private fun makeRoom(current: Chat) {
        val others = opened.values.filter { it !== current && !it.isOnScreen }.iterator()
        while (others.hasNext() && (opened.size > CAPACITY || opened.values.sumOf { it.size } > MOST)) {
            opened.remove(others.next().address)
        }
    }

    internal fun heard(notice: LiveNotice.ChatsChanged) {
        val id = notice.workspaceId.lowercase()
        for (chat in openedNow().filter { it.workspaceId == id }) {
            val revisions = notice.revisions
            if (revisions == null) chat.askAgain() else revisions[chat.address.chatId]?.let(chat::announce)
        }
    }

    /** Any of them can have changed without a notice. */
    internal fun askAgain(): Unit = openedNow().forEach { it.askAgain() }

    /** The workspaces that are active now. Another one is archived, or the access to it ended. */
    internal fun keepOnly(workspaceIds: Set<String>) {
        kept.keepOnly(organizationId, workspaceIds)
        val (shown, others) = openedNow().filter { it.workspaceId !in workspaceIds }.partition { it.isOnScreen }
        close(others)
        // Only the server can say which of both it is.
        shown.forEach { it.askAgain() }
    }

    internal fun remove(workspaceId: String) {
        kept.remove(workspaceId)
        val ended = openedNow().filter { it.workspaceId == workspaceId }
        ended.forEach { it.end() }
        close(ended)
    }

    private fun openedNow(): List<Chat> = synchronized(opened) { opened.values.toList() }

    private fun close(chats: List<Chat>): Unit =
        synchronized(opened) { chats.forEach { opened.remove(it.address, it) } }

    private val Chat.workspaceId: String get() = address.workspace.workspaceId

    private companion object {
        const val CAPACITY = 12

        /** Of all sessions together, in characters. */
        const val MOST = 48L * 1024 * 1024
    }
}
