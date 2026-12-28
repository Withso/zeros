package build.zeros.core.composer

import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException

/**
 * The drafts of an account, as text, so a later launch has them. As with [build.zeros.core.SavedReads], nothing here
 * fails, and nothing is kept of what the account can't see any more.
 */
public interface SavedDrafts {
    /** All of them. The ids in the addresses are in lowercase, except those of chats. */
    public suspend fun drafts(account: AccountKey): Map<ChatAddress, String>

    /** Null erases it. */
    public suspend fun save(
        account: AccountKey,
        chat: ChatAddress,
        draft: String?,
    )

    /** All of a workspace, in whichever organization it is. */
    public suspend fun eraseWorkspace(
        account: AccountKey,
        placement: Placement,
        workspaceId: String,
    )
}

/** What the list of chats shows of a chat with a draft. */
public data class UnsentDraft(
    /** Its beginning on one line, with pills by their names. Empty when there are only tiles. */
    val words: String,
    val tiles: List<TileContent>,
)

/**
 * What an account has started to write in its chats and not sent. It is kept for the next launch, one save at a time and
 * each with the newest words, so fast typing writes no more than it needs. Everything here runs on the one thread of
 * [scope].
 */
public class Drafts(
    private val account: AccountKey,
    private val saved: SavedDrafts,
    private val scope: CoroutineScope,
    /** A long pasted text takes too long to write out on the thread of [scope]. */
    private val encoding: CoroutineDispatcher = Dispatchers.Default,
) {
    private val mutableAll = MutableStateFlow<Map<ChatAddress, Draft>>(emptyMap())

    /** By addresses in lowercase. An empty one is here as long as its field needs it, but it is not kept. */
    public val all: StateFlow<Map<ChatAddress, Draft>> = mutableAll.asStateFlow()

    private val mutableUnsent = MutableStateFlow<Map<ChatAddress, UnsentDraft>>(emptyMap())

    /** Those with something in them, for a list of chats. It doesn't change while a file goes up. */
    public val unsent: StateFlow<Map<ChatAddress, UnsentDraft>> = mutableUnsent.asStateFlow()

    /** Those the storage has. */
    private var written = emptyMap<ChatAddress, Draft>()
    private val ended = mutableListOf<Pair<Placement, String>>()
    private var saving: Job? = null
    private val transfers = mutableMapOf<ChatAddress, Job>()

    /** Made before the saved ones were read, to be made on them again. Null from then on. */
    private var early: MutableList<(Map<ChatAddress, Draft>) -> Map<ChatAddress, Draft>>? = mutableListOf()
    private val restoring =
        scope.launch {
            val texts = saved.drafts(account)
            written =
                withContext(encoding) {
                    texts.mapNotNull { (chat, text) -> decoded(text)?.let { chat to it } }.toMap()
                }
            val changes = early.orEmpty()
            early = null
            show(changes.fold(written) { drafts, change -> change(drafts) })
            save()
        }

    /** From here on [all] has what earlier launches kept. */
    public suspend fun restored(): Unit = restoring.join()

    public val isRestored: Boolean get() = early == null

    public operator fun get(chat: ChatAddress): Draft = all.value[chat.lowercase()] ?: Draft()

    /** A [change] can be made twice, so it depends on nothing but the draft. */
    public fun change(
        chat: ChatAddress,
        change: (Draft) -> Draft,
    ) {
        val address = chat.lowercase()
        update { it + (address to change(it[address] ?: Draft())) }
    }

    /** Only the owner of a transfer can write this draft until the store answers. Other chats keep saving. */
    private fun transfer(
        chat: ChatAddress,
        work: suspend () -> Boolean,
    ): Deferred<Boolean> {
        val earlier = transfers[chat]
        val writing = saving
        val job =
            scope.async(start = CoroutineStart.LAZY) {
                restored()
                earlier?.join()
                writing?.join()
                work()
            }
        transfers[chat] = job
        job.invokeOnCompletion { if (transfers.remove(chat, job)) save() }
        job.start()
        return job
    }

    /** A setup repair waits for the existing transfer of this chat, without delaying other chats. */
    public suspend fun awaitSubmission(chat: ChatAddress) {
        transfers[chat.lowercase()]?.join()
    }

    /** The queue writes the remaining field in the same transaction that accepts the outgoing message. */
    public fun submit(
        chat: ChatAddress,
        rest: Draft,
        enqueue: suspend (String?) -> Boolean,
    ) {
        val address = chat.lowercase()
        show(all.value + (address to rest))
        store(address, rest, enqueue)
    }

    /** Delete and Undo must commit the field and the queue before either change is confirmed. */
    internal suspend fun exchange(
        chat: ChatAddress,
        rest: Draft,
        commit: suspend (String?) -> Boolean,
    ): Draft? =
        scope
            .async {
                restored()
                val address = chat.lowercase()
                val before = get(address)
                val stored =
                    store(address, rest) { text ->
                        if (!commit(text)) return@store false
                        show(all.value + (address to rest))
                        true
                    }
                before.takeIf { stored.await() }
            }.await()

    private fun store(
        address: ChatAddress,
        rest: Draft,
        enqueue: suspend (String?) -> Boolean,
    ): Deferred<Boolean> =
        transfer(address) {
            val remaining = rest.lasting
            val text = remaining?.let { withContext(encoding) { it.encoded() } }
            if (!enqueue(text)) return@transfer false
            written = if (remaining == null) written - address else written + (address to remaining)
            true
        }

    /** The first message of a new chat gave it another id. */
    public fun move(
        from: ChatAddress,
        to: ChatAddress,
    ) {
        val old = from.lowercase()
        update { drafts -> drafts[old]?.let { drafts - old + (to.lowercase() to it) } ?: drafts }
    }

    /** The access to the workspace ended. */
    public fun forget(
        placement: Placement,
        workspaceId: String,
    ) {
        val id = workspaceId.lowercase()
        transfers
            .filterKeys { it.isIn(placement, id) }
            .values
            .toList()
            .forEach { it.cancel() }
        ended += placement to id
        update { drafts -> drafts.filterKeys { !it.isIn(placement, id) } }
    }

    /**
     * Uploads the files of every draft in [workspace] and shows in the drafts how far they are, until it is cancelled. A
     * message that waits to be sent keeps its own ones, see [Uploads.keep], by any name but the id of a chat. The tiles in
     * [coming] are still being copied, so they have to wait.
     */
    public suspend fun upload(
        workspace: WorkspaceAddress,
        uploads: Uploads,
        coming: StateFlow<Set<String>> = MutableStateFlow(emptySet()),
    ) {
        val address = workspace.lowercase()
        var last = emptySet<ChatAddress>()
        combine(all, uploads.states, coming) { drafts, _, _ ->
            drafts.filterKeys { it.workspace == address }
        }.collect { drafts ->
            for (chat in last - drafts.keys) uploads.keep(chat.chatId, emptyList())
            for ((chat, draft) in drafts) uploads.keep(chat.chatId, draft.tiles.filter { it.id !in coming.value })
            last = drafts.keys
            val states = uploads.states.value
            for ((chat, draft) in drafts) if (draft.updated(states) !== draft) change(chat) { it.updated(states) }
        }
    }

    /** Waits until all is saved. */
    public suspend fun settled() {
        restored()
        while (transfers.isNotEmpty()) transfers.values.first().join()
        saving?.join()
    }

    private fun update(change: (Map<ChatAddress, Draft>) -> Map<ChatAddress, Draft>) {
        early?.add(change)
        show(change(all.value))
        save()
    }

    private fun show(drafts: Map<ChatAddress, Draft>) {
        mutableAll.value = drafts.filterValues { it != Draft() }
        mutableUnsent.value =
            drafts
                .filterValues {
                    !it.isEmpty || it.handoff != null || it.revision != null
                }.mapValues { it.value.unsent }
    }

    private fun save() {
        if (early != null || saving?.isActive == true) return
        saving =
            scope.launch {
                while (true) {
                    ended.removeFirstOrNull()?.let { (placement, workspaceId) ->
                        saved.eraseWorkspace(account, placement, workspaceId)
                        written = written.filterKeys { !it.isIn(placement, workspaceId) }
                    }
                    val snapshot = all.value
                    val chat =
                        (snapshot.keys + written.keys).find {
                            it !in transfers &&
                                snapshot[it]?.lasting != written[it]
                        }
                    if (chat != null) {
                        val draft = snapshot[chat]?.lasting
                        val text = draft?.let { withContext(encoding) { it.encoded() } }
                        saved.save(account, chat, text)
                        written = if (draft == null) written - chat else written + (chat to draft)
                    } else if (ended.isEmpty()) {
                        break
                    }
                }
            }
    }

    /**
     * Another app can cut its text in the middle of an emoji. The half that is left would take the next sign with it
     * when it is saved, and then nothing of the draft could be read. As bytes and back it is a question mark.
     */
    private fun Draft.encoded() = WireJson.encodeToString(this).encodeToByteArray().decodeToString()

    private fun decoded(text: String): Draft? =
        try {
            WireJson.decodeFromString<Draft>(text)
        } catch (_: SerializationException) {
            null
        }
}

/** What a later launch can go on with, or null. */
private val Draft.lasting: Draft?
    get() {
        if (isEmpty && handoff == null && revision == null) return null
        return copy(
            tiles = tiles.map { if (it.state is TileState.Uploading) it.copy(state = TileState.Waiting) else it },
        )
    }

private val Draft.unsent: UnsentDraft
    get() {
        val start =
            words.text
                .trimStart()
                .take(MOST_WORDS)
                .dropLastWhile { it.isHighSurrogate() }
        val named = start.map { words.pills[it]?.short ?: it.takeUnless(Words.Marks::contains)?.toString().orEmpty() }
        val line =
            named
                .joinToString("")
                .split(spaces)
                .filter { it.isNotEmpty() }
                .joinToString(" ")
        return UnsentDraft(line, tiles.map { it.content })
    }

private val Pill.short: String
    get() =
        when (this) {
            is Pill.File -> path.substringAfterLast('/')
            is Pill.Folder -> "${path.substringAfterLast('/')}/"
            is Pill.Command -> "/$name"
            is Pill.Skill -> label
            is Pill.PullRequest -> "#$number"
        }

/** More characters than a line of a phone has. */
private const val MOST_WORDS = 200
private val spaces = Regex("""\s+""")

private fun ChatAddress.isIn(
    placement: Placement,
    workspaceId: String,
): Boolean = workspace.placement == placement && workspace.workspaceId == workspaceId

private fun ChatAddress.lowercase() = copy(workspace = workspace.lowercase())

private fun WorkspaceAddress.lowercase() =
    copy(organizationId = organizationId.lowercase(), workspaceId = workspaceId.lowercase())
