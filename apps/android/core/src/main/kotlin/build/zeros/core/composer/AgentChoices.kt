package build.zeros.core.composer

import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Clock

/** What a person chose for the next message of each chat, and for the next new chat. It is one account's. */
public class AgentChoices(
    account: AccountKey,
    saved: SavedReads,
    scope: CoroutineScope,
    clock: Clock,
) {
    private val saves = OrderedSaves(account, saved, scope, clock)
    private val mutableChats = MutableStateFlow(emptyMap<ChatAddress, AgentChoice>())
    private val mutableLast = MutableStateFlow<AgentChoice?>(null)

    /** By chat, until its message is sent. From then on the chat itself says what it ran with. */
    public val chats: StateFlow<Map<ChatAddress, AgentChoice>> = mutableChats.asStateFlow()

    /** What a new chat starts with. */
    public val last: StateFlow<AgentChoice?> = mutableLast.asStateFlow()

    init {
        scope.launch {
            val copy = saved.read(account, SavedReadOwner.Account, NAME)?.let { decoded(it.value) }
            // Something chosen while this was read is newer.
            mutableLast.compareAndSet(null, copy)
        }
    }

    /** An inherited mode stays in its own chat even while its first turn waits offline. */
    public fun keep(
        chat: ChatAddress,
        choice: AgentChoice,
    ) {
        mutableChats.update { it + (chat to choice) }
    }

    public fun choose(
        chat: ChatAddress,
        choice: AgentChoice,
    ) {
        keep(chat, choice)
        // Neither Plan nor a paid speed carries over to an unrelated chat.
        val lasting =
            choice.copy(
                permissionMode = if (choice.isPlan) AgentChoice.FULL else choice.permissionMode,
                speed = null,
            )
        if (lasting == mutableLast.value) return
        mutableLast.value = lasting
        saves.save(SavedReadOwner.Account, NAME, WireJson.encodeToString(lasting))
    }

    public fun sent(chat: ChatAddress): Unit = mutableChats.update { it - chat }

    private fun decoded(text: String): AgentChoice? =
        try {
            WireJson.decodeFromString<AgentChoice>(text)
        } catch (_: IllegalArgumentException) {
            null
        }

    private companion object {
        const val NAME = "composer.agent"
    }
}
