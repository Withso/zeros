package build.zeros.composer

import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import build.zeros.composer.intake.Found
import build.zeros.composer.intake.Intake
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.Source
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.Placed
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.add
import build.zeros.core.composer.find
import build.zeros.core.composer.move
import build.zeros.core.composer.pastedTile
import build.zeros.core.composer.putBack
import build.zeros.core.composer.remove
import build.zeros.core.composer.withComment
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import java.time.LocalTime
import java.util.UUID
import kotlin.time.Duration.Companion.seconds

/** Brings things into the tiles of a draft and takes them out. A copy goes on in [work] when the chat is left. */
internal class Attaching(
    private var draft: TileDraft,
    private val intake: Intake,
    private val work: CoroutineScope,
    /** For each chat, because something can be shared with it before its field opens. */
    private val allLeftOut: MutableStateFlow<Map<ChatAddress?, Int>> = MutableStateFlow(emptyMap()),
    private val imports: MutableMap<Job, ChatAddress> = mutableMapOf(),
) {
    var onInsert: () -> Unit = {}
    var onReserve: () -> (Tile) -> Unit = { ::arrive }

    private val mutableNotice = MutableStateFlow<ComposerNotice?>(null)
    private val mutablePhotos = MutableStateFlow<Map<String, Uri>>(emptyMap())

    /** How many didn't fit into the message the last time. */
    val leftOut: Int get() = allLeftOut.value[draft.chat] ?: 0
    val missed: Flow<Int> = allLeftOut.map { leftOut }
    private var inProgress by mutableIntStateOf(0)
    val importing get() = inProgress > 0
    val notice: StateFlow<ComposerNotice?> = mutableNotice.asStateFlow()

    /** The photo of the panel behind a tile. The tile may be gone by now. */
    val photos: StateFlow<Map<String, Uri>> = mutablePhotos.asStateFlow()

    /** One of the three is another one. */
    val news: Flow<Unit> = combine(allLeftOut, notice, photos) { _, _, _ -> }

    private var fading: Job? = null
    private val order = Mutex()

    /** The last one, which can come back. */
    private var removed: Placed? = null

    /** By tile, until its copy is erased. */
    private val leaving = mutableMapOf<String, Job>()

    /** Taken out of the message that is being changed. It may still stay as it was. */
    private val takenOut = mutableSetOf<String>()

    /** The other app may still be looking up a source before its tile has an id. */
    fun moved(next: ChatAddress) {
        draft = (draft as OpenDraft).at(next)
    }

    private fun Job.importing(): Job {
        if (draft.chat == null) {
            inProgress++
            invokeOnCompletion { inProgress-- }
            return this
        }
        draft.chat?.let { imports[this] = it }
        invokeOnCompletion { imports.remove(this) }
        return this
    }

    fun add(sources: List<Source>) {
        val held = intake.hold(sources)
        work.launch { bring(sources) }.importing().invokeOnCompletion { held.close() }
    }

    fun take(
        received: Received,
        /** Words that are too few for a tile. */
        onWords: (String) -> Unit,
    ) {
        val held = received.heldBy(intake)
        work
            .launch {
                held.text?.let { text ->
                    val tile = pastedTile(text, newId(), LocalTime.now())
                    if (tile == null) {
                        onWords(text)
                        if (text.isNotEmpty()) onInsert()
                    } else {
                        attach(listOf(tile))
                    }
                }
                bring(held.files)
            }.importing()
            // Also when the account is gone before this begins.
            .invokeOnCompletion { held.close() }
    }

    /** Adding an edited conversation replaces its earlier snapshot in place, even in a full field. */
    fun attach(comment: TileContent.Comment): Boolean {
        val tile = Tile(newId(), comment)
        val leftOut = draft.now.withComment(tile).leftOut
        allLeftOut.update { it + (draft.chat to leftOut) }
        draft.change { it.withComment(tile).draft }
        return leftOut == 0
    }

    fun attach(contents: Iterable<TileContent>): Boolean =
        attach(
            contents
                .filter { new ->
                    draft.now.tiles.none {
                        it.content == new
                    }
                }.map { Tile(newId(), it) },
        ).isEmpty()

    /** The ids of those that didn't fit any more. */
    private fun attach(tiles: List<Tile>): List<String> {
        if (tiles.isEmpty()) return emptyList()
        val leftOut = draft.now.add(tiles).leftOut
        allLeftOut.update { it + (draft.chat to leftOut) }
        draft.change { it.add(tiles).draft }
        if (tiles.size > leftOut) onInsert()
        return tiles.takeLast(leftOut).map { it.id }
    }

    private suspend fun bring(sources: List<Source>) {
        val (fitting, receive) =
            order.withLock {
                val receive = onReserve()
                val found = sources.map(intake::reserve)
                val leftOut = attach(found.map { it.tile }).toSet()
                found.filter { it.tile.id in leftOut }.forEach { intake.leaveOut(it) }
                mutablePhotos.value += found.filter { it.source.isInPanel }.associate { it.tile.id to it.source.uri }
                found.filter { it.tile.id !in leftOut } to receive
            }
        coroutineScope {
            for (one in fitting) launch { load(one, receive) }
        }
    }

    // The provider may ignore cancellation. Its worker must not keep the field waiting for a reply.
    private suspend fun load(
        pending: Found,
        receive: (Tile) -> Unit,
    ) {
        var tile = pending.tile
        val worker =
            work.async {
                val found = intake.inspect(pending)
                tile = found.tile
                receive(tile)
                intake.bring(found, receive)
            }
        if (withTimeoutOrNull(IMPORT_LIMIT) { worker.await() } != null) return
        worker.cancel()
        if (tile.id in intake.coming.value) {
            receive(tile.copy(state = TileState.NotFound, retryImport = true))
            intake.interrupt(pending)
            work.launch { intake.cancelCopy(tile.id) }
        }
    }

    fun retry(id: String) {
        val source = intake.retry(id) ?: return
        val held = intake.hold(listOf(source))
        val receive = onReserve()
        val pending = intake.reserve(source)
        draft.replace(id, listOf(pending.tile))
        work
            .launch {
                intake.forget(id)
                load(pending, receive)
            }.importing()
            .invokeOnCompletion { held.close() }
    }

    /** One that was taken away in the meantime can still come back, and then as it is now. */
    fun arrive(tile: Tile) {
        removed = removed?.let { if (it.tile.id == tile.id) it.copy(tile = tile) else it }
        draft.replace(tile.id, listOf(tile))
    }

    fun takeOut(uris: List<Uri>) {
        work.launch {
            // A second tap can be faster than the first one was looked at.
            val tapped = order.withLock { photos.value.filterValues(uris::contains).keys }
            for (id in tapped) {
                // Android also tells this of a photo that was taken away in the field, and that one can come back.
                if (draft.now.find(id) == null) continue
                draft.change { it.remove(id) }
                letGo(id)
            }
        }
    }

    /** Its copy stays until it can't come back any more. */
    fun remove(id: String) {
        val placed = draft.now.find(id) ?: return
        draft.change { it.remove(id) }
        removed = placed
        show(ComposerNotice.Removed)
        leaving.remove(id)?.cancel()
        leaving[id] =
            work.launch {
                delay(UNDO)
                leaving -= id
                if (removed?.tile?.id == id) removed = null
                if (draft.find(id) == null) letGo(id)
            }
    }

    private fun letGo(id: String) {
        // A local draft can still be on disk until its replacement is committed.
        val open = draft as? OpenDraft ?: return
        if (open.changing.value == null) work.launch { intake.forget(id) } else takenOut += id
    }

    /** Another message comes into the field, so nothing that was taken out can come back. */
    fun settle(
        /** The message before it stays as it was, with everything. */
        isUnchanged: Boolean = false,
    ) {
        if (notice.value == ComposerNotice.Removed) show(null)
        removed = null
        leaving.values.forEach { it.cancel() }
        val gone = (leaving.keys + takenOut).filter { draft.find(it) == null }
        leaving.clear()
        takenOut.clear()
        if (!isUnchanged) for (id in gone) work.launch { intake.forget(id) }
    }

    fun undoRemove() {
        val placed = removed ?: return
        removed = null
        leaving.remove(placed.tile.id)?.cancel()
        draft.change { it.putBack(placed) }
        show(null)
    }

    fun move(
        id: String,
        index: Int,
    ): Unit = draft.change { it.move(id, index) }

    fun useAsPictures(id: String) {
        val film = draft.find(id)?.tile ?: return
        work.launch {
            val pictures = intake.pictures(film)
            if (pictures.isEmpty()) return@launch show(ComposerNotice.NotFound)
            draft.replace(id, pictures)
            letGo(id)
        }
    }

    fun explain(tile: Tile) {
        show(
            when (tile.state) {
                TileState.TooLarge -> ComposerNotice.TooLarge
                TileState.NotAllowed -> ComposerNotice.NotAllowed
                TileState.NotFound -> ComposerNotice.NotFound
                else -> return
            },
        )
    }

    fun reportLeftOut(count: Int) {
        allLeftOut.update { it + (draft.chat to count) }
    }

    fun closeProblem() {
        allLeftOut.update { it - draft.chat }
    }

    /** It goes by itself. */
    fun show(notice: ComposerNotice?) {
        fading?.cancel()
        mutableNotice.value = notice
        if (notice == null) return
        fading =
            work.launch {
                delay(if (notice == ComposerNotice.Removed) UNDO else READ)
                mutableNotice.value = null
            }
    }

    private fun newId() = "${UUID.randomUUID()}"

    private companion object {
        val IMPORT_LIMIT = 120.seconds
        val UNDO = 10.seconds
        val READ = 4.seconds
    }
}
