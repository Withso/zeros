package build.zeros.core.above

import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.asks.Form
import build.zeros.core.asks.PlanResult
import build.zeros.core.auth.AccountKey
import build.zeros.core.trouble.Trouble
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException

/** What the person put away in one workspace. The server remembers none of it. */
@Serializable
internal data class PutAway(
    /** Keys of troubles that every session shows. */
    val troubles: List<String> = emptyList(),
    val chats: Map<String, OfChat> = emptyMap(),
) {
    @Serializable
    data class OfChat(
        val tools: List<Tool> = emptyList(),
        val plans: List<String> = emptyList(),
        val results: Map<String, PlanResult> = emptyMap(),
        /** The notes to a plan that went into the queue, so none goes twice. */
        val notes: List<String> = emptyList(),
        val forms: Map<String, Written> = emptyMap(),
    ) {
        val pendingPlans: Set<String> get() = results.values.mapNotNullTo(mutableSetOf()) { it.pendingAskId }
    }

    @Serializable
    data class Written(
        val execution: String?,
        val words: Map<String, String>,
    ) {
        override fun toString(): String = "Written(hidden)"
    }

    fun withForm(
        form: Form,
        words: Map<String, String>,
    ): PutAway =
        changed(form.chatId) { chat ->
            val fields = form.fields.filterNot { it.isSecret }.map { it.id }
            val safe = words.filterKeys { it in fields }
            val forms =
                if (safe.isEmpty()) {
                    chat.forms - form.id
                } else {
                    chat.forms +
                        (form.id to Written(form.executionId, safe))
                }
            chat.copy(forms = forms)
        }

    fun keepForms(
        chatId: String,
        waiting: List<Form>,
    ): PutAway =
        changed(chatId) { chat ->
            val forms =
                chat.forms.filter { (id, draft) ->
                    waiting.any { it.id == id && it.executionId == draft.execution }
                }
            chat.copy(forms = forms)
        }

    /** A hint stays dismissed in this chat. A wait belongs to just one turn. */
    @Serializable
    data class Tool(
        val turnId: String,
        val key: String,
        val waiting: Boolean = key.endsWith(":wait"),
    )

    fun of(chatId: String): OfChat = chats[chatId] ?: OfChat()

    /** The keys that count in [turnId]. */
    fun keys(
        chatId: String,
        turnId: String?,
    ): Set<String> = troubles.toSet() + of(chatId).tools.filter { !it.waiting || it.turnId == turnId }.map { it.key }

    fun with(
        trouble: Trouble.Dismissible,
        chatId: String,
        turnId: String?,
    ): PutAway =
        when {
            trouble !is Trouble.ToolSignIn -> copy(troubles = troubles.and(trouble.key))
            turnId == null -> this
            else -> changed(chatId) { it.copy(tools = it.tools.and(Tool(turnId, trouble.key, trouble.isWaiting))) }
        }

    fun withResult(
        chatId: String,
        planId: String,
        result: PlanResult,
    ): PutAway =
        changed(chatId) {
            // The queue can be restored before prompt status. Only history clears a known acceptance.
            val previous = it.results[planId]
            if (previous?.pendingAskId != null && previous.replyId == result.replyId) return@changed it
            val results = it.results - planId
            val recent =
                results.keys
                    .toList()
                    .takeLast(MOST - 1)
                    .toSet()
            val kept = results.filter { (id, old) -> id in recent || old.pendingAskId != null }
            it.copy(results = kept + (planId to result))
        }

    fun shown(
        chatId: String,
        messages: Set<String>,
    ): PutAway =
        changed(chatId) { chat ->
            val results =
                chat.results.mapValues { (_, result) ->
                    if (result.pendingAskId != null &&
                        result.replyId in messages
                    ) {
                        result.copy(pendingAskId = null)
                    } else {
                        result
                    }
                }
            chat.copy(results = results)
        }

    fun withPlans(
        chatId: String,
        plans: Set<String>,
    ): PutAway = changed(chatId) { it.copy(plans = plans.toList()) }

    fun withNote(
        chatId: String,
        noteId: String,
    ): PutAway = changed(chatId) { it.copy(notes = it.notes.and(noteId)) }

    /** The chat that changed last is at the end. */
    private fun changed(
        chatId: String,
        change: (OfChat) -> OfChat,
    ): PutAway {
        val next = change(of(chatId))
        if (next == of(chatId)) return this
        val others = chats - chatId
        val recent =
            others.keys
                .toList()
                .takeLast(MOST - 1)
                .toSet()
        val kept =
            buildMap {
                for ((id, chat) in others) {
                    if (id in recent) {
                        put(id, chat)
                    } else {
                        val hints = chat.tools.filterNot { it.waiting }
                        val pending = chat.results.filterValues { it.pendingAskId != null }
                        if (hints.isNotEmpty() || pending.isNotEmpty() || chat.forms.isNotEmpty()) {
                            put(id, OfChat(tools = hints, results = pending, forms = chat.forms))
                        }
                    }
                }
                put(chatId, next)
            }
        return copy(chats = kept)
    }

    private fun <T> List<T>.and(item: T): List<T> = (this - item + item).takeLast(MOST)
}

/** The most of each that are worth keeping. */
private const val MOST = 50

/** Keeps it for the next start of the app. */
internal class KeptPutAway(
    private val account: AccountKey,
    workspace: WorkspaceAddress,
    private val saved: SavedReads,
    private val saves: OrderedSaves,
    scope: CoroutineScope,
) {
    private val owner = SavedReadOwner.Workspace(workspace)
    private val mutableState = MutableStateFlow<PutAway?>(null)

    /** Null until it is read. */
    val state: StateFlow<PutAway?> = mutableState.asStateFlow()

    init {
        scope.launch { mutableState.value = read() ?: PutAway() }
    }

    suspend fun restored(): PutAway = state.filterNotNull().first()

    suspend fun change(change: (PutAway) -> PutAway) {
        val before = restored()
        val next = change(before)
        if (next == before) return
        mutableState.value = next
        saves.save(owner, NAME, WireJson.encodeToString(next))
    }

    fun erase(): Unit = saves.save(owner, NAME, null)

    private suspend fun read(): PutAway? =
        saved.read(account, owner, NAME)?.let {
            try {
                WireJson.decodeFromString<PutAway>(it.value)
            } catch (_: SerializationException) {
                null
            }
        }

    private companion object {
        const val NAME = "desk"
    }
}
