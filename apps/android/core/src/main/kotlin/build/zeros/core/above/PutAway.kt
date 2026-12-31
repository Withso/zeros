package build.zeros.core.above

import build.zeros.core.OrderedSaves
import build.zeros.core.SavedReadOwner
import build.zeros.core.SavedReads
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.asks.Answer
import build.zeros.core.asks.Ask
import build.zeros.core.asks.AsksState
import build.zeros.core.asks.FieldValue
import build.zeros.core.asks.Form
import build.zeros.core.asks.Pick
import build.zeros.core.asks.Plan
import build.zeros.core.asks.PlanResult
import build.zeros.core.asks.Question
import build.zeros.core.asks.wordsIn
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
import java.security.MessageDigest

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
        val questions: Map<String, Written> = emptyMap(),
        val deciding: Map<String, PendingDecision> = emptyMap(),
    ) {
        val pendingPlans: Set<String> get() = results.values.mapNotNullTo(mutableSetOf()) { it.pendingAskId }
    }

    @Serializable
    data class Written(
        val execution: String?,
        val words: Map<String, String>,
        val request: String? = null,
        val choices: Map<String, Set<String>> = emptyMap(),
    ) {
        /** Older records had only an execution. Bind those once, filtering against the live ordinary fields. */
        fun forForm(form: Form): Written? {
            if (execution != form.executionId) return null
            val identity = form.identity()
            if (request != null) return takeIf { request == identity }
            return copy(words = form.ordinary(words), request = identity)
        }

        fun returnWords(giveBack: (String) -> Unit) {
            val text = words.values.filter(String::isNotBlank).joinToString("\n")
            if (text.isNotEmpty()) giveBack(text)
        }

        fun matches(question: Question): Boolean = execution == question.executionId && request == question.identity()

        override fun toString(): String = "Written(hidden)"
    }

    fun withForm(
        form: Form,
        words: Map<String, String>,
    ): PutAway =
        changed(form.chatId) { chat ->
            val safe = form.ordinary(words)
            val forms =
                if (safe.isEmpty()) {
                    chat.forms - form.id
                } else {
                    chat.forms +
                        (form.id to Written(form.executionId, safe, form.identity()))
                }
            chat.copy(forms = forms)
        }

    /** The plan note before confirmation. Only a parked decision has a queue id. */
    @Serializable
    data class PendingDecision(
        val id: String?,
        val request: String,
        val words: String?,
    ) {
        override fun toString(): String = "PendingDecision(hidden)"
    }

    fun deciding(
        plan: Plan,
        id: String?,
        words: String?,
    ): PutAway =
        changed(plan.chatId) { chat ->
            if (id == null && words == null) return@changed chat
            val pending = PendingDecision(id, plan.identity(), words)
            chat.copy(deciding = chat.deciding + (plan.id to pending))
        }

    fun clearDecision(
        chatId: String,
        askId: String,
        note: PendingDecision,
    ): PutAway =
        changed(chatId) { chat ->
            if (chat.deciding[askId] != note) return@changed chat
            chat.copy(deciding = chat.deciding - askId)
        }

    fun handedOff(
        chatId: String,
        id: String,
    ): PutAway = changed(chatId) { chat -> chat.copy(deciding = chat.deciding.filterValues { it.id != id }) }

    /** Delivery or return to the composer consumes only the matching saved values. */
    fun consume(
        ask: Ask,
        answer: Answer,
    ): PutAway =
        changed(ask.chatId) { chat ->
            when (ask) {
                is Plan -> {
                    val pending = chat.deciding[ask.id] ?: return@changed chat
                    if (pending.request != ask.identity() || pending.words != ask.wordsIn(answer)) return@changed chat
                    chat.copy(deciding = chat.deciding - ask.id)
                }

                is Form -> {
                    val draft = chat.forms[ask.id]?.forForm(ask) ?: return@changed chat
                    val values = (answer as? Answer.Values)?.values
                    val left =
                        draft.words.filter { (id, words) ->
                            values != null && (values[id] as? FieldValue.Words)?.words != words
                        }
                    val rest = chat.forms - ask.id
                    val forms = if (left.isEmpty()) rest else rest + (ask.id to draft.copy(words = left))
                    chat.copy(forms = forms)
                }

                is Question -> {
                    val draft = chat.questions[ask.id] ?: return@changed chat
                    if (!draft.matches(ask)) return@changed chat
                    val picks = (answer as? Answer.Picks)?.picks.orEmpty()
                    val left = draft.words.filter { (id, words) -> picks[id]?.words != words }
                    val rest = chat.questions - ask.id
                    if (left.isEmpty()) {
                        chat.copy(questions = rest)
                    } else {
                        chat.copy(questions = rest + (ask.id to draft.copy(words = left)))
                    }
                }

                else -> {
                    chat
                }
            }
        }

    fun keepForms(
        chatId: String,
        state: AsksState,
        giveBack: (String) -> Unit,
    ): PutAway =
        changed(chatId) { chat ->
            val forms =
                buildMap {
                    for ((id, saved) in chat.forms) {
                        val row = state.waiting.find { it.ask.id == id }
                        if (row == null) {
                            if (!state.isComplete && state.notice?.askId != id) {
                                put(id, saved)
                            } else if (saved.request != null) {
                                saved.returnWords(giveBack)
                            }
                            continue
                        }
                        if (!row.mayAnswer && saved.request == null) {
                            put(id, saved)
                            continue
                        }
                        val form = row.ask as? Form
                        val draft = form?.let(saved::forForm)
                        if (draft != null) {
                            if (draft.words.isNotEmpty()) put(id, draft)
                        } else if (saved.request != null) {
                            saved.returnWords(giveBack)
                        }
                    }
                }
            chat.copy(forms = forms)
        }

    fun withQuestion(
        question: Question,
        picks: Map<String, Pick>,
    ): PutAway =
        changed(question.chatId) { chat ->
            val safe =
                question.items.filterNot { it.isSecret }.mapNotNull { item ->
                    picks[item.id]?.let { item.id to it }
                }
            val words = safe.mapNotNull { (id, pick) -> pick.words?.let { id to it } }.toMap()
            val choices = safe.associate { (id, pick) -> id to pick.options }
            val remaining = chat.questions - question.id
            if (safe.isEmpty()) return@changed chat.copy(questions = remaining)
            val saved = Written(question.executionId, words, question.identity(), choices)
            chat.copy(questions = remaining + (question.id to saved))
        }

    /** A partial answer still belongs to the person when its question ends on another device. */
    fun keepQuestions(
        chatId: String,
        state: AsksState,
        giveBack: (String) -> Unit,
    ): PutAway =
        changed(chatId) { chat ->
            val keep =
                chat.questions.filter { (id, draft) ->
                    val row = state.waiting.find { it.ask.id == id }
                    if (row == null && !state.isComplete && state.notice?.askId != id) return@filter true
                    val question = row?.ask as? Question
                    if (question != null && draft.matches(question)) return@filter true
                    draft.returnWords(giveBack)
                    false
                }
            chat.copy(questions = keep)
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
                        val drafts =
                            chat.forms.isNotEmpty() || chat.questions.isNotEmpty() || chat.deciding.isNotEmpty()
                        if (hints.isNotEmpty() || pending.isNotEmpty() || drafts) {
                            val keep =
                                chat.copy(tools = hints, plans = emptyList(), results = pending, notes = emptyList())
                            put(id, keep)
                        }
                    }
                }
                put(chatId, next)
            }
        return copy(chats = kept)
    }

    private fun <T> List<T>.and(item: T): List<T> = (this - item + item).takeLast(MOST)
}

private fun Form.ordinary(words: Map<String, String>): Map<String, String> {
    val ids = fields.filter { !it.isSecret && (it.input is Form.Input.Text || it.input is Form.Input.Number) }
    return ids.mapNotNull { field -> words[field.id]?.let { field.id to it } }.toMap()
}

/**
 * Stable ordered request fields, excluding deadlines. The workspace, chat, request id and execution are separate keys.
 * Keep only a fixed-size digest. JSON separates adjacent strings, nulls and the empty string unambiguously.
 */
internal fun Plan.identity(): String =
    fingerprint { addAll(listOf("plan", WireJson.encodeToString(agent), id, executionId, text)) }

private fun Form.identity(): String =
    fingerprint {
        addAll(listOf("form", WireJson.encodeToString(agent), server, host, message))
        for (field in fields) {
            addAll(listOf(field.id, field.label, field.description))
            addAll(listOf(field.isRequired.toString(), field.isSecret.toString()))
            when (val input = field.input) {
                is Form.Input.Text -> {
                    addAll(listOf("text", input.first, input.takesEmpty.toString(), input.keepsBlanks.toString()))
                    addAll(listOf(input.format, input.minLength.toString(), input.maxLength.toString()))
                }

                is Form.Input.Number -> {
                    addAll(listOf("number", input.first, input.whole.toString()))
                    addAll(listOf(input.minimum.toString(), input.maximum.toString()))
                }

                is Form.Input.OneOf -> {
                    addAll(listOf("one", input.first))
                    options(input.options)
                }

                is Form.Input.SomeOf -> {
                    addAll(listOf("many", WireJson.encodeToString(input.first.sorted()), input.takesNone.toString()))
                    addAll(listOf(input.minItems.toString(), input.maxItems.toString()))
                    options(input.options)
                }

                is Form.Input.YesOrNo -> {
                    addAll(listOf("boolean", input.first.toString()))
                }

                Form.Input.Unknown -> {
                    add("unknown")
                }
            }
        }
    }

private fun MutableList<String?>.options(options: List<Form.Option>) {
    add(options.size.toString())
    for (option in options) addAll(listOf(option.id, option.label, option.description))
}

private fun Question.identity(): String =
    fingerprint {
        addAll(listOf("question", WireJson.encodeToString(agent), agentWaits.toString(), canDecline.toString()))
        for (item in items) {
            addAll(listOf(item.id, item.prompt, item.header, item.suggestion))
            addAll(listOf(item.takesSeveral.toString(), item.takesWords.toString(), item.isSecret.toString()))
            addAll(listOf(item.takesEmptyWords.toString(), item.keepsBlanks.toString(), item.options.size.toString()))
            for (option in item.options) {
                addAll(listOf(option.id, option.label, option.description, option.preview, option.link))
                addAll(listOf(option.isRecommended.toString(), option.isPreselected.toString()))
                add(option.isExclusive.toString())
            }
        }
    }

private fun fingerprint(fields: MutableList<String?>.() -> Unit): String {
    val bytes = WireJson.encodeToString(buildList(fields)).encodeToByteArray()
    return MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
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
        restored()
        changeLoaded(change)
    }

    /** A visit starts only after the read. Apply the result on the desk thread before publishing the new cards. */
    @Synchronized
    fun changeLoaded(change: (PutAway) -> PutAway) {
        val before = checkNotNull(state.value)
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
