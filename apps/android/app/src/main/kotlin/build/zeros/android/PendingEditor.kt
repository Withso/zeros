package build.zeros.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import build.zeros.composer.Composers
import build.zeros.core.composer.Draft
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.part
import build.zeros.core.create.MadeWorkspace
import build.zeros.core.create.PendingCreate
import build.zeros.core.create.SavedCreates
import build.zeros.core.create.WorkspaceCreates
import build.zeros.core.home.AccountHome
import build.zeros.core.home.AccountPlace
import build.zeros.core.home.OrganizationHome
import build.zeros.core.send.SendResult
import build.zeros.core.send.SubmittedDraft
import build.zeros.core.send.message
import build.zeros.core.send.options
import build.zeros.core.sharedCheckoutPath
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Keep edits and picker callbacks on this create even when the organization or screen changes. */
internal class PendingEditor(
    private val account: AccountHome,
    private val composers: Composers,
    private val saved: SavedCreates,
    private val delivery: DeliveryWork,
    initial: PendingCreate,
    parent: CoroutineScope,
) {
    private val scope = parent + SupervisorJob(parent.coroutineContext[Job])
    private val organization = initial.selection.organizationId
    private val id = initial.id
    private val lane = Mutex()
    private val drafts = composers.drafts
    private val home: OrganizationHome?
        get() {
            val current = account.place.value as? AccountPlace.Inside ?: return null
            return current.home.takeIf { it.organizationId == organization }
        }
    private var changed: Draft? = null
    private var committed = initial.field
    var failed by mutableStateOf(false)
        private set
    var stopping by mutableStateOf(false)
        private set
    var sending by mutableStateOf(false)
        private set
    val field =
        composers.localField(initial.field, scope) {
            if (!sending) {
                changed = it
                save()
            }
        }

    private suspend fun useOwner(action: suspend (OrganizationHome, WorkspaceCreates) -> Boolean): Boolean {
        val current = home
        if (current != null && action(current, current.creates(saved, drafts))) return true
        if (current != null && current === home) return false
        var accepted = false
        account.deliver(organization) { serving ->
            accepted =
                withContext(scope.coroutineContext.minusKey(Job)) {
                    action(serving, serving.creates(saved, drafts))
                }
        }
        return accepted
    }

    private suspend fun write(value: Draft): Boolean =
        useOwner { _, owner ->
            if (owner.editPending(id) { value }) return@useOwner true
            val made =
                owner.state.value
                    ?.made
                    ?.get(id) ?: return@useOwner false
            drafts.awaitSubmission(made.chat)
            val base = committed
            drafts.change(made.chat) { it.afterTransfer(base, value) }
            committed = value
            drafts.persisted(made.chat)
        }

    private suspend fun flush(): Boolean {
        while (true) {
            val next = changed ?: return true
            failed = !write(next)
            if (failed) return false
            committed = next
            if (changed === next) changed = null
        }
    }

    private var saving = false

    fun save() {
        if (saving || sending) return
        saving = true
        scope.launch {
            try {
                lane.withLock { flush() }
            } finally {
                saving = false
            }
        }
    }

    var visible = false
        private set

    fun showing(visible: Boolean) {
        this.visible = visible
        field.flush()
        if (visible) {
            scope.launch {
                lane.withLock { if (this@PendingEditor.visible) useOwner { _, owner -> owner.showing(id, true) } }
            }
        }
    }

    fun stop() {
        if (stopping) return
        stopping = true
        scope.launch {
            try {
                lane.withLock { useOwner { _, owner -> owner.stop(id) } }
            } finally {
                stopping = false
            }
        }
    }

    suspend fun refused() {
        if (field.copying || sending || !finish()) return
        lane.withLock { home?.creates(saved, drafts)?.recoverDraft(id, explicit = false) }
    }

    var moved by mutableStateOf(false)
        private set

    fun recover() {
        scope.launch {
            if (!finish()) return@launch
            lane.withLock {
                val owner = home?.creates(saved, drafts) ?: return@withLock
                moved = owner.recoverDraft(id, explicit = true)
                if (!moved) failed = owner.storageFailed.value
            }
        }
    }

    fun retry() {
        scope.launch {
            lane.withLock {
                val current = home ?: return@withLock
                val owner = current.creates(saved, drafts)
                if (owner.state.value
                        ?.pending
                        ?.get(id)
                        ?.active != false
                ) {
                    return@withLock
                }
                failed = delivery.admit { home === current && owner.retry(id) } != true
            }
        }
    }

    fun send(from: OrganizationHome) {
        if (sending || !visible || home !== from || !field.ready) return
        field.flush()
        val frozen = field.current
        if (frozen.isEmpty) return
        // The writer still owns the tapped draft. The field and picker now belong to the next one.
        sending = true
        val empty = Draft(choice = frozen.choice)
        field.reserve(frozen.tiles)
        field.restore(empty)
        scope.launch {
            var accepted = false
            try {
                lane.withLock {
                    val owner = from.creates(saved, drafts)
                    if (!flush() || home !== from) return@withLock
                    val exact =
                        owner.state.value
                            ?.pending
                            ?.get(id)
                            ?.field
                    accepted =
                        (exact == frozen && owner.send(id, exact)) ||
                        sendAfterTransfer(
                            from,
                            owner.state.value
                                ?.made
                                ?.get(id),
                            frozen,
                        )
                    failed = !accepted && owner.storageFailed.value
                }
            } finally {
                field.reserve(emptyList())
                if (accepted) {
                    committed = empty
                } else {
                    field.restore(frozen.withLaterEdits(field.current))
                }
                changed = field.current.takeUnless { !failed && it == committed }
                sending = false
                if (changed != null) save()
            }
        }
    }

    private suspend fun sendAfterTransfer(
        home: OrganizationHome,
        made: MadeWorkspace?,
        frozen: Draft,
    ): Boolean {
        val chat = made?.chat ?: return false
        val options = frozen.choice?.options ?: return false
        drafts.awaitSubmission(chat)
        if (home !== this.home || drafts[chat] != frozen) return false
        val sender = home.senders.open(made.workspace.id, chat.chatId)
        var accepted = false
        drafts.submit(chat, Draft(choice = frozen.choice)) { text ->
            try {
                accepted =
                    sender.send(
                        frozen.message(made.workspace.sharedCheckoutPath),
                        options,
                        submitted = SubmittedDraft(text),
                    ) is SendResult.Saved
                accepted
            } catch (_: kotlinx.coroutines.CancellationException) {
                currentCoroutineContext().ensureActive()
                false
            }
        }
        drafts.awaitSubmission(chat)
        if (!accepted) drafts.change(chat) { it.afterTransfer(Draft(choice = frozen.choice), frozen) }
        return accepted
    }

    suspend fun finish(): Boolean {
        snapshotFlow { !field.copying && !sending }.first { it }
        field.flush()
        return lane.withLock {
            if (!flush()) return@withLock false
            if (!visible) useOwner { _, owner -> owner.showing(id, false) }
            true
        }
    }

    fun close() {
        if (scope.isActive) scope.cancel()
    }
}

internal fun Draft.withLaterEdits(later: Draft): Draft {
    val combined =
        when {
            later.words.text.isEmpty() -> words
            words.text.isEmpty() -> later.words
            else -> EditedWords(words, words.text.length).insert("\n").insert(later.words).words
        }
    return copy(words = combined, tiles = tiles + later.tiles)
}

/** A picker can finish after the real chat has been edited or sent from another window. */
internal fun Draft.afterTransfer(
    base: Draft,
    incoming: Draft,
): Draft {
    if (this == base || (this == Draft() && base.isEmpty)) return incoming
    val added = incoming.tiles.filter { tile -> base.tiles.none { it.id == tile.id } }
    val combined =
        tiles.map { tile ->
            val old = base.tiles.firstOrNull { it.id == tile.id }
            if (old == tile) incoming.tiles.firstOrNull { it.id == tile.id } ?: tile else tile
        } + added.filter { tile -> tiles.none { it.id == tile.id } }
    val next =
        when {
            words == base.words -> {
                incoming.words
            }

            incoming.words == base.words || words == incoming.words -> {
                words
            }

            else -> {
                val source = incoming.words
                val start = if (source.text.startsWith(base.words.text)) base.words.text.length else 0
                val from = source.text.indexOfFirstFrom(start)
                val delta = source.part(from, source.text.length)
                val here = EditedWords(words, words.text.length)
                if (delta.isBlank) words else (if (words.isBlank) here else here.insert("\n")).insert(delta).words
            }
        }
    return copy(words = next, tiles = combined)
}

private fun String.indexOfFirstFrom(start: Int): Int {
    var index = start
    while (index < length && this[index].isWhitespace()) index++
    return index
}
