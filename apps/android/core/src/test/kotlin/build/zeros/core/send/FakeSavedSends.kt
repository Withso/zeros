package build.zeros.core.send

import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import build.zeros.core.live.text
import kotlinx.coroutines.delay
import kotlinx.coroutines.yield
import kotlinx.serialization.json.jsonObject
import java.io.IOException
import kotlin.time.Duration

/** What lies on the disk of the phone, however often the app is closed. */
internal class FakeSavedSends : SavedSends {
    class Saved(
        val head: String,
        val messages: Map<String, String>,
    )

    val saved = mutableMapOf<ChatAddress, Saved>()
    val drafts = mutableMapOf<ChatAddress, String>()
    var isFull = false
    var isUnreadable = false

    /** Runs after something was saved, before anyone knows. */
    var afterSave: () -> Unit = {}

    /** How long the disk takes, before it has something and after that. */
    var time: () -> Duration = { Duration.ZERO }

    /** The request of a message that may have arrived. */
    fun body(id: String): String {
        val message = saved.values.firstNotNullOf { it.messages[id] }
        return checkNotNull(WireJson.parseToJsonElement(message).jsonObject.text("body"))
    }

    override suspend fun sendQueue(
        account: AccountKey,
        chat: ChatAddress,
    ): SavedSendQueue? {
        yield()
        delay(time())
        if (isUnreadable) throw IOException()
        return saved[chat]?.let { SavedSendQueue(it.head, it.messages) }
    }

    override suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        change: SendQueueChange,
    ): Boolean {
        yield()
        delay(time())
        if (isFull) return false
        val messages = saved[chat]?.messages.orEmpty() - change.gone + change.messages
        val head = change.head
        if (head == null) saved -= chat else saved[chat] = Saved(head, messages)
        change.submitted?.let { submitted ->
            if (submitted.rest == null) drafts -= chat else drafts[chat] = submitted.rest
        }
        change.moved?.let { moved ->
            drafts[chat.copy(chatId = moved.chatId)] = checkNotNull(moved.text)
            moved.onStored()
        }
        afterSave()
        yield()
        delay(time())
        return true
    }

    override suspend fun chatsWithSends(
        account: AccountKey,
        organizationId: String,
    ): List<ChatAddress> {
        if (isUnreadable) throw IOException()
        return saved
            .filter { (chat, saved) ->
                chat.workspace.organizationId == organizationId && saved.messages.any()
            }.keys
            .toList()
    }

    override suspend fun messages(account: AccountKey): List<String> {
        if (isUnreadable) throw IOException()
        return saved.values.flatMap { it.messages.values }
    }

    override suspend fun eraseSends(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    ) {
        saved.keys.removeAll { it.workspace.placement == placement && it.workspace.workspaceId == workspaceId }
    }
}
