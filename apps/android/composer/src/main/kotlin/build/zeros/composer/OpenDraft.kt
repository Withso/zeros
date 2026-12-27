package build.zeros.composer

import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.Draft
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.Placed
import build.zeros.core.composer.Tile
import build.zeros.core.composer.find
import build.zeros.core.composer.replace
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged

/** What stands in the field: the draft of its chat, or in the meantime a message that is being changed. */
internal class OpenDraft(
    val chat: ChatAddress,
    private val drafts: Drafts,
) {
    data class Changing(
        val asked: MessageToChange,
        val draft: Draft = asked.message,
    )

    var retryMove: AgentChoice? = null
    val moving = MutableStateFlow<AgentChoice?>(null)

    fun revised() = drafts.revised()

    fun submit(
        rest: Draft,
        send: suspend (String?) -> Boolean,
    ) = drafts.submit(chat, rest, send)

    private val mutableChanging = MutableStateFlow<Changing?>(null)
    val changing: StateFlow<Changing?> = mutableChanging.asStateFlow()

    val isRestored: Boolean get() = drafts.isRestored

    suspend fun restored(): Unit = drafts.restored()

    val now: Draft get() = changing.value?.draft ?: drafts[chat]

    val all: Flow<Draft> = combine(drafts.all, changing) { _, _ -> now }.distinctUntilChanged()

    /** The message that is being changed under the id [changed], and null once it isn't. Without one, that of the chat. */
    fun of(changed: String?): Draft? =
        if (changed == null) drafts[chat] else changing.value?.takeIf { it.asked.id == changed }?.draft

    fun all(changed: String?): Flow<Draft?> =
        combine(drafts.all, changing) { _, _ -> of(changed) }.distinctUntilChanged()

    fun begin(message: MessageToChange?) {
        retryMove = null
        mutableChanging.value = message?.let(::Changing)
    }

    fun change(change: (Draft) -> Draft) {
        val changing = changing.value
        if (changing == null) {
            drafts.change(chat, change)
        } else {
            mutableChanging.value = changing.copy(draft = change(changing.draft))
            drafts.revised()
        }
    }

    /** That of the chat, also while another message stands in the field. */
    fun changeOwn(change: (Draft) -> Draft): Unit = drafts.change(chat, change)

    /** A tile can be on its way in one of the two while the other one is shown. */
    fun replace(
        id: String,
        others: List<Tile>,
    ) {
        // A copy started by a previous field can finish after rotation and a move.
        val owner =
            drafts.all.value.entries
                .firstOrNull {
                    it.key.workspace == chat.workspace && it.value.find(id) != null
                }?.key
        if (owner != null) drafts.change(owner) { it.replace(id, others) }
        if (changing.value != null) change { it.replace(id, others) }
    }

    fun at(address: ChatAddress): OpenDraft = OpenDraft(address, drafts)

    fun find(id: String): Placed? = now.find(id) ?: drafts[chat].find(id)
}
