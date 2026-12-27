package build.zeros.core.composer

import build.zeros.core.Placement
import build.zeros.core.WireJson
import build.zeros.core.WorkspaceAddress
import build.zeros.core.auth.AccountKey
import build.zeros.core.chat.ChatAddress
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException

/**
 * Drafts are kept only while the account can still see their workspace.
 */
public interface SavedDrafts {
    /** All of them. The ids in the addresses are in lowercase, except those of chats. */
    public suspend fun drafts(account: AccountKey): Map<ChatAddress, String>

    /** The changes belong to one transaction. Null erases a draft. False leaves them all as they were. */
    public suspend fun saveDrafts(
        account: AccountKey,
        changes: Map<ChatAddress, String?>,
    ): Boolean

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
    private var moving = emptySet<ChatAddress>()
    private var restoredTiles = emptySet<String>()

    /** Made before the saved ones were read, to be made on them again. Null from then on. */
    private var early: MutableList<(Map<ChatAddress, Draft>) -> Map<ChatAddress, Draft>>? = mutableListOf()
    private val restoring =
        scope.launch {
            val texts = saved.drafts(account)
            written =
                withContext(encoding) {
                    texts.mapNotNull { (chat, text) -> decoded(text)?.let { chat to it } }.toMap()
                }
            restoredTiles =
                buildSet {
                    for (draft in written.values) {
                        for (tile in draft.tiles) {
                            if (tile.state == TileState.Waiting || tile.state == TileState.Failed) add(tile.id)
                        }
                    }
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

    /** Neither half can be saved alone, even behind a save already under way. */
    public fun move(
        from: ChatAddress,
        to: ChatAddress,
    ) {
        val old = from.lowercase()
        val next = to.lowercase()
        require(old.workspace == next.workspace)
        moving = moving + old + next
        update { drafts -> drafts[old]?.let { drafts - old + (next to it.fromChat(old.chatId)) } ?: drafts }
    }

    /** The queue already saved this draft in the transaction that removed its message. */
    public fun received(
        chat: ChatAddress,
        draft: Draft,
    ) {
        val address = chat.lowercase()
        draft.lasting?.let { written = written + (address to it) }
        change(address) { draft }
    }

    /** The access to the workspace ended. */
    public fun forget(
        placement: Placement,
        workspaceId: String,
    ) {
        val id = workspaceId.lowercase()
        ended += placement to id
        moving = moving.filterNotTo(mutableSetOf()) { it.isIn(placement, id) }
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
            // Register the new owner before releasing the old one, or an in-flight chunk is cancelled.
            for ((chat, draft) in drafts) {
                uploads.keep(
                    chat.chatId,
                    draft.tiles.filter { it.id !in coming.value },
                    restoredTiles,
                )
            }
            for (chat in last - drafts.keys) uploads.keep(chat.chatId, emptyList())
            last = drafts.keys
            val states = uploads.states.value
            for ((chat, draft) in drafts) if (draft.updated(states) !== draft) change(chat) { it.updated(states) }
        }
    }

    /** Waits until all is saved. */
    public suspend fun settled() {
        restored()
        saving?.join()
    }

    private fun update(change: (Map<ChatAddress, Draft>) -> Map<ChatAddress, Draft>) {
        early?.add(change)
        show(change(all.value))
        save()
    }

    private fun show(drafts: Map<ChatAddress, Draft>) {
        mutableAll.value = drafts.filterValues { it != Draft() }
        mutableUnsent.value = drafts.filterValues { !it.isEmpty }.mapValues { it.value.unsent }
    }

    private fun save() {
        if (early != null || saving?.isActive == true) return
        saving =
            scope.launch {
                val refused = mutableSetOf<ChatAddress>()
                while (true) {
                    ended.removeFirstOrNull()?.let { (placement, workspaceId) ->
                        saved.eraseWorkspace(account, placement, workspaceId)
                        written = written.filterKeys { !it.isIn(placement, workspaceId) }
                    }
                    val snapshot = all.value
                    val batch = moving.takeIf { it.none(refused::contains) }.orEmpty()
                    moving -= batch
                    val chats =
                        batch.ifEmpty {
                            val chat =
                                (snapshot.keys + written.keys).find {
                                    it !in moving && it !in refused && snapshot[it]?.lasting != written[it]
                                }
                            setOfNotNull(chat)
                        }
                    if (chats.isEmpty()) {
                        if (ended.isEmpty()) break
                        continue
                    }
                    val changes = chats.associateWith { snapshot[it]?.lasting }
                    val texts = withContext(encoding) { changes.mapValues { it.value?.encoded() } }
                    if (!saved.saveDrafts(account, texts)) {
                        moving += batch
                        refused += chats
                        continue
                    }
                    written = written - chats + changes.mapNotNull { (chat, draft) -> draft?.let { chat to it } }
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
internal val Draft.lasting: Draft?
    get() {
        if (isEmpty) return null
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
