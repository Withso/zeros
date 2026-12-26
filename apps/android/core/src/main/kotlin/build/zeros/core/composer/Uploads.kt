package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.io.IOException
import java.util.Base64
import java.util.UUID
import kotlin.time.Duration.Companion.seconds

/** The live connection of one workspace, as far as uploads need it. */
public interface UploadLink {
    public val state: StateFlow<UploadLinkState>

    /**
     * `attachment.write` with [params]. One request can hold a megabyte, which takes a slow phone a minute. Throws
     * [UploadRefused], or [IOException] when no answer came.
     */
    public suspend fun write(params: JsonObject): JsonElement
}

public enum class UploadLinkState { Open, Offline, Asleep }

/** The workspace answered an upload with an error. */
public class UploadRefused(
    public val code: String,
) : IOException(code)

/** The copies of files that lie on this phone. */
public fun interface TileFiles {
    /**
     * [length] bytes from [offset] on. Null when the file isn't there any more, or is shorter. Waits while the file is
     * still being copied. Throws [IOException] when it can't be read now.
     */
    public suspend fun read(
        place: String,
        offset: Long,
        length: Int,
    ): ByteArray?
}

/** What a tile waits for before its upload starts or goes on. */
public enum class WaitsFor { Turn, Connection, Workspace }

/**
 * Brings the files of one workspace's messages there, two at a time in the order of their tiles. It only uses a
 * connection that is open, so it never wakes the workspace. Everything here runs on the one thread of [scope].
 */
public class Uploads(
    private val workspaceId: String,
    private val link: UploadLink,
    private val files: TileFiles,
    private val scope: CoroutineScope,
    private val encoding: CoroutineDispatcher = Dispatchers.Default,
    private val chunkBytes: Int = AttachmentPolicy.CHUNK_BYTES,
    private val newId: () -> String = { "${UUID.randomUUID()}" },
) {
    private val mutableStates = MutableStateFlow<Map<String, TileState>>(emptyMap())

    /** How far each tile is, by its id. A tile that isn't named here has no news. */
    public val states: StateFlow<Map<String, TileState>> = mutableStates.asStateFlow()

    private val mutableWaitsFor = MutableStateFlow(link.state.value.waitsFor)

    /** The same for every tile that waits. */
    public val waitsFor: StateFlow<WaitsFor> = mutableWaitsFor.asStateFlow()

    private val uploads = mutableMapOf<String, Upload>()

    /** The ids of the tiles of each message, in their order. */
    private val orders = linkedMapOf<String, List<String>>()

    init {
        scope.launch {
            link.state.collect { state ->
                mutableWaitsFor.value = state.waitsFor
                if (state != UploadLinkState.Open) uploads.values.filter { it.isRunning }.forEach(::pause)
                fill()
            }
        }
    }

    /**
     * The [tiles] that a [message] has now. New ones go up, ones that are gone are given up, and one that comes back
     * within a few seconds goes on where it was. A message is a draft, or one that waits to be sent.
     */
    public fun keep(
        message: String,
        tiles: List<Tile>,
    ) {
        val uploaded = tiles.filter { it.content.isUploaded && it.state !is TileState.Ready && !it.state.isFaulty }
        orders[message] = uploaded.map { it.id }
        if (uploaded.isEmpty()) orders -= message
        for (tile in uploaded) {
            val upload = uploads.getOrPut(tile.id) { Upload(tile, newId()) }
            upload.leaving?.cancel()
            upload.leaving = null
            val state = if (tile.state == TileState.Failed) TileState.Failed else TileState.Waiting
            if (tile.id !in states.value) show(upload, state)
        }
        val wanted = orders.values.flatten().toSet()
        for (upload in uploads.values) if (upload.tile.id !in wanted && upload.leaving == null) leave(upload)
        fill()
    }

    /** A person tries a failed one again. It goes on where it stopped. */
    public fun retry(tileId: String) {
        val upload = uploads[tileId] ?: return
        if (states.value[tileId] != TileState.Failed) return
        upload.tries = 0
        show(upload, TileState.Waiting)
        fill()
    }

    private fun fill() {
        if (link.state.value != UploadLinkState.Open) return
        val waiting = orders.values.flatten().filter { states.value[it] == TileState.Waiting }
        val free = AT_ONCE - uploads.values.count { it.isRunning }
        waiting.distinct().take(maxOf(free, 0)).forEach { start(uploads.getValue(it)) }
    }

    private fun start(upload: Upload) {
        show(upload, TileState.Uploading(upload.sent))
        val running =
            scope.launch(start = CoroutineStart.LAZY) {
                val end = finish(upload)
                upload.running = null
                show(upload, end)
                fill()
            }
        upload.running = running
        running.start()
    }

    private fun pause(upload: Upload) {
        upload.running?.cancel()
        upload.running = null
        show(upload, TileState.Waiting)
    }

    private fun leave(upload: Upload) {
        if (upload.isRunning) pause(upload)
        upload.leaving =
            scope.launch {
                delay(BACK_AGAIN)
                uploads -= upload.tile.id
                val last = states.value[upload.tile.id]
                mutableStates.value -= upload.tile.id
                if (last !is TileState.Ready) startOver(upload)
            }
    }

    private fun show(
        upload: Upload,
        state: TileState,
    ) {
        mutableStates.value += upload.tile.id to state
    }

    /** Tries until it is there or no try is left. */
    private suspend fun finish(upload: Upload): TileState {
        while (true) {
            try {
                return bring(upload)
            } catch (_: IOException) {
                // When the connection broke, this is paused before the wait is over, and it doesn't count as a try.
                delay(PAUSES.getOrElse(upload.tries) { PAUSES.first() })
                if (upload.tries == PAUSES.size) return TileState.Failed
                upload.tries++
            }
        }
    }

    private suspend fun bring(upload: Upload): TileState {
        // A large one may be there since before the app was closed. A small one is sent as quickly as it is asked for.
        if (upload.hasBegun || upload.size > chunkBytes) find(upload)?.let { return it }
        while (true) {
            val bytes = read(upload, minOf(upload.size - upload.sent, chunkBytes.toLong()).toInt())
            if (bytes == null) {
                startOver(upload)
                return TileState.NotFound
            }
            val answer = send(upload, bytes)
            if (answer?.pending == false) return answer.ready
            show(upload, TileState.Uploading(upload.sent))
        }
    }

    /** Null when the workspace turns out to have [bytes] already. */
    private suspend fun send(
        upload: Upload,
        bytes: ByteArray,
    ): Written? {
        val base64 = withContext(encoding) { Base64.getEncoder().encodeToString(bytes) }
        val unanswered = upload.unanswered
        val isLast = upload.sent + bytes.size == upload.size
        upload.hasBegun = true
        upload.unanswered = bytes.size
        val answer =
            try {
                write(upload) {
                    put("uploadId", upload.id)
                    put("totalBytes", upload.size)
                    put("offset", upload.sent)
                    put("base64", base64)
                }.also { if (it.pending == isLast) throw UploadRefused(INVALID) }
            } catch (refused: UploadRefused) {
                upload.unanswered = 0
                if (unanswered > 0 && !isLast) {
                    upload.sent += unanswered
                    return null
                }
                startOver(upload)
                throw refused
            }
        upload.unanswered = 0
        upload.sent += bytes.size
        if (upload.sent > upload.furthest) {
            upload.furthest = upload.sent
            upload.tries = 0
        }
        return answer
    }

    /** The whole file, if the workspace has it already. */
    private suspend fun find(upload: Upload): TileState? =
        try {
            val answer = write(upload) { put("resolve", true) }
            if (answer.bytes != upload.size) throw UploadRefused(INVALID)
            answer.ready
        } catch (refused: UploadRefused) {
            if (refused.code != UNAVAILABLE) throw refused
            null
        }

    /** The workspace forgets a part of a file by itself after some minutes, so telling it can fail. */
    private suspend fun startOver(upload: Upload) {
        val id = upload.id
        val hasPart = upload.sent > 0 || upload.unanswered > 0
        upload.id = newId()
        upload.sent = 0
        upload.unanswered = 0
        if (!hasPart || link.state.value != UploadLinkState.Open) return
        try {
            write(upload) {
                put("uploadId", id)
                put("abort", true)
            }
        } catch (_: IOException) {
        }
    }

    private suspend fun write(
        upload: Upload,
        more: JsonObjectBuilder.() -> Unit,
    ): Written {
        val params =
            buildJsonObject {
                put("workspaceId", workspaceId)
                put("attachmentId", upload.tile.id)
                put("filename", upload.name)
                put("mimeType", upload.mimeType)
                put("base64", "")
                more()
            }
        val answer = link.write(params)
        currentCoroutineContext().ensureActive()
        return try {
            WireJson.decodeFromJsonElement<Written>(answer)
        } catch (_: SerializationException) {
            throw UploadRefused(INVALID)
        }
    }

    private suspend fun read(
        upload: Upload,
        length: Int,
    ): ByteArray? {
        val text = upload.text ?: return files.read(upload.place, upload.sent, length)
        val start = upload.sent.toInt()
        return text.copyOfRange(start, start + length)
    }

    private companion object {
        const val AT_ONCE = 2
        const val INVALID = "ATTACHMENT_INVALID"
        const val UNAVAILABLE = "ATTACHMENT_UNAVAILABLE"
        val PAUSES = listOf(1.seconds, 4.seconds, 16.seconds)

        /** Longer than the notice with "Undo" stands. */
        val BACK_AGAIN = 10.seconds
    }
}

private class Upload(
    val tile: Tile,
    /** The workspace knows the parts of one try by it. */
    var id: String,
) {
    private val file = tile.content as? TileContent.File
    private val pasted = tile.content as? TileContent.PastedText

    val text: ByteArray? = pasted?.text?.encodeToByteArray()
    val place: String = file?.place.orEmpty()
    val size: Long = file?.size ?: text?.size?.toLong() ?: 0
    val name: String = (file?.name ?: pasted?.name).orEmpty().ifBlank { "attachment" }
    val mimeType: String = file?.mimeType?.ifBlank { "application/octet-stream" } ?: "text/plain"

    var running: Job? = null
    val isRunning: Boolean get() = running != null

    /** Forgets it soon. */
    var leaving: Job? = null

    var hasBegun = false

    /** What the workspace said it has. */
    var sent = 0L

    /** Sent after that without an answer, so the workspace may have it, too. */
    var unanswered = 0
    var furthest = 0L

    /** By itself, since it last got further. */
    var tries = 0
}

@Serializable
private data class Written(
    val relativePath: String = "",
    val absolutePath: String = "",
    val bytes: Long = 0,
    val pending: Boolean = false,
) {
    val ready: TileState get() = TileState.Ready(relativePath, absolutePath)
}

private val UploadLinkState.waitsFor: WaitsFor
    get() =
        when (this) {
            UploadLinkState.Open -> WaitsFor.Turn
            UploadLinkState.Offline -> WaitsFor.Connection
            UploadLinkState.Asleep -> WaitsFor.Workspace
        }
