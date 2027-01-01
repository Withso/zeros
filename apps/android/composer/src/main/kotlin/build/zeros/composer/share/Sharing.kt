package build.zeros.composer.share

import android.content.ContentResolver
import android.content.Context
import android.graphics.Bitmap
import androidx.compose.ui.graphics.asImageBitmap
import build.zeros.composer.Composers
import build.zeros.composer.MessageRules
import build.zeros.composer.intake.Intake
import build.zeros.composer.intake.Received
import build.zeros.composer.intake.isFilm
import build.zeros.composer.intake.isPhoto
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.DisposableHandle
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * What another app shared, until the person picks a chat for it or closes the screen. It belongs to the main thread,
 * which [scope] runs on, and has to live longer than the screen, which Android builds again when the phone is turned.
 * It needs no account, so something can also be shared before the sign-in.
 */
public class Sharing(
    context: Context,
    private val scope: CoroutineScope,
    private val resolver: ContentResolver = context.applicationContext.contentResolver,
    /** For small pictures of the files. The other app can take long for them. */
    private val io: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(2),
) {
    /** Only looks at the files. They are copied once a chat is picked. */
    private val intake = Intake(context, context.cacheDir, MessageRules, resolver)
    private var received: Received? = null
    private var looking: Job? = null
    private var onEnd: DisposableHandle? = null

    private val mutableLook = MutableStateFlow<SharedLook?>(null)

    /** For [ShareScreen]. Null while nothing waits for a chat. */
    public val look: StateFlow<SharedLook?> = mutableLook.asStateFlow()

    /** Something that came before and has no chat yet is let go. */
    public fun take(received: Received) {
        close()
        // The person can go back to the other app right after they picked a chat.
        val held = received.heldBy(intake)
        this.received = held
        // The chooser can end without a choice or a tap on Close.
        onEnd = scope.coroutineContext.job.invokeOnCompletion { held.close() }
        mutableLook.value = SharedLook(received.files.indices.map(::unknown), received.text)
        looking = scope.launch { look(received) }
    }

    /** The person picked a [chat]. Whoever calls this opens it, and its field has everything. */
    public fun give(
        chat: ChatAddress,
        composers: Composers,
    ) {
        release()?.let { composers.share(it, chat) }
    }

    /** Transfer the held files to the chosen field, which closes them after copying. */
    public fun release(accept: (Received) -> Boolean = { true }): Received? {
        val held = received?.takeIf(accept) ?: return null
        received = null
        close()
        return held
    }

    /** The person doesn't want to share it any more. */
    public fun close() {
        onEnd?.dispose()
        onEnd = null
        looking?.cancel()
        received?.close()
        received = null
        mutableLook.value = null
    }

    private suspend fun look(received: Received) {
        val tiles = intake.look(received.files).map { it.tile }
        mutableLook.value =
            SharedLook(
                tiles.mapIndexed { index, tile ->
                    SharedLook.File(tile.settled, isComing = tile.hasPicture && index < AttachmentPolicy.MAX_COUNT)
                },
                received.text,
            )
        coroutineScope {
            // More don't fit into a message, and hundreds of pictures take the memory of the whole app.
            for ((tile, source) in tiles.zip(received.files).take(AttachmentPolicy.MAX_COUNT)) {
                if (tile.hasPicture) launch { show(withContext(io) { resolver.smallPicture(source.uri) }, tile.id) }
            }
        }
    }

    private fun show(
        picture: Bitmap?,
        id: String,
    ) {
        mutableLook.update { look ->
            look?.copy(
                files =
                    look.files.map {
                        if (it.tile.id == id) it.copy(picture = picture?.asImageBitmap(), isComing = false) else it
                    },
            )
        }
    }
}

/** Before the other app said anything about it. */
private fun unknown(index: Int) =
    SharedLook.File(Tile("$index", TileContent.File("", "", 0, ""), TileState.Ready()), isComing = true)

/** Nothing uploads it here, so it doesn't wait. */
private val Tile.settled: Tile get() = if (state == TileState.Waiting) copy(state = TileState.Ready()) else this

/** One that can't be read or can't go along says why, and the other app isn't asked for more. */
private val Tile.hasPicture: Boolean
    get() = !state.isFaulty && (content as TileContent.File).mimeType.let { it.isPhoto || it.isFilm }
