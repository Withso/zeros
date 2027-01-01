package build.zeros.composer

import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.Draft
import build.zeros.core.composer.DraftRevision
import build.zeros.core.composer.Drafts
import build.zeros.core.composer.Placed
import build.zeros.core.composer.Tile
import build.zeros.core.composer.find
import build.zeros.core.composer.replace
import build.zeros.core.send.followedBy
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged

internal interface TileDraft {
    val now: Draft
    val chat: ChatAddress? get() = null

    fun change(change: (Draft) -> Draft)

    fun replace(
        id: String,
        others: List<Tile>,
    ) = change { it.replace(id, others) }

    fun find(id: String): Placed? = now.find(id)
}

/** What stands in the field: the draft of its chat, or in the meantime a message that is being changed. */
internal class OpenDraft(
    override val chat: ChatAddress,
    private val drafts: Drafts,
) : TileDraft {
    data class Changing(
        val asked: MessageToChange,
        val draft: Draft = asked.message,
        val choice: AgentChoice? = asked.choice,
    )

    var retryMove: AgentChoice? = null
    val moving = MutableStateFlow<AgentChoice?>(null)

    fun revised() = drafts.revised()

    private val mutableChanging = MutableStateFlow<Changing?>(null)
    val changing: StateFlow<Changing?> = mutableChanging.asStateFlow()

    val isRestored: Boolean get() = drafts.isRestored

    suspend fun restored(): Unit = drafts.restored()

    override val now: Draft get() = changing.value?.draft ?: drafts[chat]

    val all: Flow<Draft> = combine(drafts.all, changing) { _, _ -> now }.distinctUntilChanged()

    /** The message that is being changed under the id [changed], and null once it isn't. Without one, that of the chat. */
    fun of(changed: String?): Draft? =
        if (changed == null) drafts[chat] else changing.value?.takeIf { it.asked.id == changed }?.draft

    fun all(changed: String?): Flow<Draft?> =
        combine(drafts.all, changing) { _, _ -> of(changed) }.distinctUntilChanged()

    private var restoring: DraftRevision? = null

    suspend fun savedRevision(): DraftRevision? {
        restored()
        if (changing.value != null || moving.value != null) return null
        return drafts[chat].revision.also { restoring = it }
    }

    /** A queued edit waits for the queue after reading its revision. Only that same read can be stale. */
    fun latest(
        id: String,
        inSession: Boolean,
        message: Draft,
    ): Draft {
        val before = restoring
        restoring = null
        if (before == null || before.message !== message || before.id != id ||
            before.isInSession != inSession
        ) {
            return message
        }
        val revision = drafts[chat].revision
        return if (revision?.id == id && revision.isInSession == inSession) revision.message else message
    }

    fun submit(
        rest: Draft,
        changed: String?,
        enqueue: suspend (String?) -> Boolean,
    ) {
        val remaining =
            if (changed == null) {
                rest
            } else {
                detach()
                val own = drafts[chat].copy(revision = null)
                if (rest.isEmpty) own else own.followedBy(rest)
            }
        drafts.submit(chat, remaining, enqueue)
    }

    fun detach() {
        mutableChanging.value = null
    }

    fun begin(message: MessageToChange?) {
        retryMove = null
        val previous = changing.value?.asked
        mutableChanging.value =
            message?.let {
                val next = if (it.restorable) latest(it.id, it.isInSession, it.message) else it.message
                Changing(it, next)
            }
        if (message?.restorable == true || previous?.restorable == true) saveRevision()
    }

    fun choose(choice: AgentChoice) {
        val edit = changing.value ?: return
        mutableChanging.value = edit.copy(choice = choice)
        if (edit.asked.restorable) saveRevision()
    }

    private fun saveRevision() {
        val revision = changing.value?.let { DraftRevision(it.asked.id, it.asked.isInSession, it.draft, it.choice) }
        drafts.change(chat) { it.copy(revision = revision) }
    }

    override fun change(change: (Draft) -> Draft) {
        val changing = changing.value
        if (changing == null) {
            drafts.change(chat, change)
        } else {
            mutableChanging.value = changing.copy(draft = change(changing.draft))
            drafts.revised()
            if (changing.asked.restorable) saveRevision()
        }
    }

    /** That of the chat, also while another message stands in the field. */
    fun changeOwn(change: (Draft) -> Draft): Unit = drafts.change(chat, change)

    /** A tile can be on its way in one of the two while the other one is shown. */
    override fun replace(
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
        if (changing.value?.draft?.find(id) != null) change { it.replace(id, others) }
    }

    fun at(address: ChatAddress): OpenDraft = OpenDraft(address, drafts)

    override fun find(id: String): Placed? = now.find(id) ?: drafts[chat].find(id)
}
