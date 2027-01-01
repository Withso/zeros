package build.zeros.core.composer

import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.request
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
import kotlinx.serialization.json.putJsonObject
import java.io.IOException
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID
import kotlin.time.Duration.Companion.seconds

/** What a tile waits for before its upload starts or goes on. */
public enum class WaitsFor { Turn, Connection, Workspace }

/**
 * Brings the files of one workspace's messages there, two at a time in the order of their tiles. It only uses a
 * connection that is open, so it never wakes the workspace. Everything here runs on the one thread of [scope].
 */
public class Uploads(
    private val workspaceId: String,
    private val link: WorkspaceLink,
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
                if (state != LinkState.Open) uploads.values.filter { it.isRunning }.forEach(::pause)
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
        restored: Set<String> = emptySet(),
    ) {
        val uploaded = tiles.filter { it.content.isUploaded && it.state !is TileState.Ready && !it.state.isFaulty }
        orders[message] = uploaded.map { it.id }
        if (uploaded.isEmpty()) orders -= message
        for (tile in uploaded) {
            uploads[tile.id]?.takeIf { !it.isOf(tile) }?.let(::giveUp)
            val upload = uploads.getOrPut(tile.id) { Upload(tile, newId(), mayBeComplete = tile.id in restored) }
            upload.leaving?.cancel()
            upload.leaving = null
            val state = if (tile.state == TileState.Failed) TileState.Failed else TileState.Waiting
            if (tile.id !in states.value) show(upload, state)
        }
        val wanted = orders.values.flatten().toSet()
        for (upload in uploads.values) if (upload.tile.id !in wanted && upload.leaving == null) leave(upload)
        fill()
    }

    /** A saved message needs only its tiles. The workspace confirms how much arrived, even after a lost reply. */
    public fun resume(
        message: String,
        tiles: List<Tile>,
    ) {
        keep(message, tiles, tiles.mapTo(mutableSetOf()) { it.id })
    }

    /** A changed copy must never complete a Send that is already waiting for the original. */
    private val submissions = mutableMapOf<Job, Set<String>>()

    public fun protect(
        tiles: List<Tile>,
        owner: Job,
    ) {
        submissions[owner] = tiles.mapTo(mutableSetOf()) { it.id }
        owner.invokeOnCompletion { scope.launch { submissions.remove(owner) } }
    }

    private fun submitting(upload: Upload) = submissions.any { (job, ids) -> job.isActive && upload.tile.id in ids }

    /** A person tries a failed one again. It goes on where it stopped. */
    public fun retry(tileId: String) {
        val upload = uploads[tileId] ?: return
        if (states.value[tileId] != TileState.Failed) return
        upload.tries = 0
        show(upload, TileState.Waiting)
        fill()
    }

    /** A person stopped it. Its tile stays, and they can try again. */
    public fun stop(tileId: String) {
        val upload = uploads[tileId] ?: return
        if (states.value[tileId] is TileState.Ready) return
        // Never in between as one that waits, because whoever hears of that starts it again.
        upload.running?.cancel()
        upload.running = null
        show(upload, TileState.Failed)
        fill()
    }

    private fun fill() {
        if (link.state.value != LinkState.Open) return
        val waiting =
            orders.values
                .flatten()
                .distinct()
                .filter { states.value[it] == TileState.Waiting }
        val free = AT_ONCE - uploads.values.count { it.isRunning }
        // The workspace holds only a few files that aren't whole, and turns new ones down until one of them is.
        val inOrder = waiting.map(uploads::getValue).sortedByDescending { it.hasPart }
        inOrder.take(maxOf(free, 0)).forEach(::start)
    }

    private fun start(upload: Upload) {
        show(upload, TileState.Uploading(upload.sent, checking = upload.mayBeComplete && upload.sent == 0L))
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

    /** What its tile stands for became another file. */
    private fun giveUp(upload: Upload) {
        upload.running?.cancel()
        upload.leaving?.cancel()
        uploads -= upload.tile.id
        mutableStates.value -= upload.tile.id
        scope.launch { startOver(upload) }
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
                val result = bring(upload)
                if (result is TileState.Ready && submitting(upload) && upload.digest != null &&
                    fingerprint(upload) != upload.digest
                ) {
                    return missing(upload)
                }
                return result
            } catch (failure: CloudFailure) {
                if (failure.code == INVALID && upload.hash != null) {
                    // A rejected receipt or an existing path cannot be trusted or overwritten.
                    startOver(upload)
                    upload.attachment = newId()
                }
            } catch (_: IOException) {
            }
            // When the connection broke, this is paused before the wait is over, and it doesn't count as a try.
            delay(PAUSES.getOrElse(upload.tries) { PAUSES.first() })
            if (upload.tries == PAUSES.size) return TileState.Failed
            upload.tries++
        }
    }

    private suspend fun bring(upload: Upload): TileState {
        if (upload.size > chunkBytes) {
            val hash = fingerprint(upload) ?: return missing(upload)
            if (upload.digest != null && upload.digest != hash) {
                startOver(upload)
                if (submitting(upload)) return TileState.Failed
            }
            upload.digest = hash
            val checked = probe(upload, hash)
            if (checked != null) {
                if (!checked.pending) return checked.ready
                if (checked.bytes == 0L && upload.mayBeComplete) {
                    find(upload, hash)?.let { return it }
                    if (upload.hash == null) return bring(upload)
                }
                upload.acknowledge(checked.bytes)
                show(upload, TileState.Uploading(upload.sent))
            } else {
                // An older worker cannot verify a partial file. Never splice a new suffix onto it.
                if (upload.hasPart) startOver(upload)
                find(upload, hash)?.let { return it }
                show(upload, TileState.Uploading(0))
            }
        } else {
            // A saved size can be an estimate from before the copy finished.
            if (upload.text == null && files.read(upload.place, upload.size, 1) != null) return TileState.Failed
            if (upload.mayBeComplete) find(upload)?.let { return it }
        }
        while (true) {
            val bytes =
                read(upload, upload.sent, minOf(upload.size - upload.sent, chunkBytes.toLong()).toInt())
                    ?: return missing(upload)
            val base64 = withContext(encoding) { Base64.getEncoder().encodeToString(bytes) }
            val end = upload.sent + bytes.size
            upload.mayBeComplete = end == upload.size
            upload.unanswered = true
            val answer =
                write(upload) {
                    put("uploadId", upload.id)
                    put("totalBytes", upload.size)
                    put("offset", upload.sent)
                    val hash = upload.hash
                    if (hash == null) {
                        put("base64", base64)
                    } else {
                        putJsonObject("resume") {
                            put("sha256", hash)
                            put("chunk", base64)
                        }
                    }
                }
            if (answer.pending != (end < upload.size) || answer.bytes != end) invalid()
            if (!answer.pending) return answer.ready
            upload.acknowledge(end)
            show(upload, TileState.Uploading(upload.sent))
        }
    }

    private suspend fun missing(upload: Upload): TileState {
        startOver(upload)
        if (submitting(upload) || upload.digest != null || upload.size > chunkBytes) return TileState.Failed
        return find(upload) ?: TileState.Failed
    }

    /** Read the phone's copy again after an interruption, even if its length and name haven't changed. */
    private suspend fun fingerprint(upload: Upload): String? =
        withContext(encoding) {
            val digest = MessageDigest.getInstance("SHA-256")
            var offset = 0L
            while (offset < upload.size) {
                ensureActive()
                val length = minOf(upload.size - offset, chunkBytes.toLong()).toInt()
                val part = read(upload, offset, length) ?: return@withContext null
                if (part.size != length) return@withContext null
                digest.update(part)
                offset += length
            }
            if (upload.text == null && files.read(upload.place, offset, 1) != null) return@withContext null
            digest.digest().toHexString()
        }

    /** After process death the saved tile and bytes identify the transfer. Only the worker knows its offset. */
    private suspend fun probe(
        upload: Upload,
        hash: String,
    ): Written? {
        val id =
            MessageDigest
                .getInstance("SHA-256")
                .digest(
                    "$workspaceId:${upload.attachment}:$hash".encodeToByteArray(),
                ).toHexString()
        val reply =
            try {
                write(upload) {
                    put("uploadId", id)
                    put("totalBytes", upload.size)
                    putJsonObject("resume") {
                        put("sha256", hash)
                        put("probe", true)
                    }
                }
            } catch (failure: CloudFailure) {
                if (failure.code == "CLOUD_V2_UNSUPPORTED") return null
                if (failure.code == INVALID) {
                    // A worker before negotiation rejects every probe. Retry a fresh identity first.
                    if (upload.attachment != upload.tile.id && upload.hash == null) return null
                    startOver(upload)
                    upload.attachment = newId()
                    return probe(upload, hash)
                }
                throw failure
            }
        if (reply.bytes !in 0..upload.size || reply.pending != (reply.bytes < upload.size)) invalid()
        upload.id = id
        upload.hash = hash
        return reply
    }

    private fun invalid(): Nothing = throw CloudFailure(CloudFailure.Reason.Refused, code = INVALID)

    /** The whole file, if the workspace has it already. */
    private suspend fun find(
        upload: Upload,
        hash: String? = null,
    ): TileState? =
        try {
            val answer =
                write(upload) {
                    put("base64", "")
                    put("resolve", true)
                }
            if (hash != null && answer.sha256 != hash) {
                // Old resolve replies only attest to name and size. Publish under a fresh folder instead.
                startOver(upload)
                upload.attachment = newId()
                null
            } else {
                if (answer.bytes != upload.size) invalid()
                answer.ready
            }
        } catch (refused: CloudFailure) {
            if (refused.code != UNAVAILABLE) throw refused
            null
        }

    /** The workspace forgets a part of a file by itself after some minutes, so telling it can fail. */
    private suspend fun startOver(upload: Upload) {
        val id = upload.id
        val hasPart = upload.hasPart
        val hash = upload.hash
        upload.hash = null
        upload.mayBeComplete = false
        upload.id = newId()
        upload.sent = 0
        upload.unanswered = false
        if (!hasPart || link.state.value != LinkState.Open) return
        try {
            write(upload) {
                put("uploadId", id)
                put("abort", true)
                if (hash == null) {
                    put("base64", "")
                } else {
                    put("totalBytes", upload.size)
                    putJsonObject("resume") { put("sha256", hash) }
                }
            }
        } catch (_: CloudFailure) {
        }
    }

    private suspend fun write(
        upload: Upload,
        more: JsonObjectBuilder.() -> Unit,
    ): Written {
        val params =
            buildJsonObject {
                put("workspaceId", workspaceId)
                put("attachmentId", upload.attachment)
                put("filename", upload.name)
                put("mimeType", upload.mimeType)
                more()
            }
        val answer = link.request(OPERATION, params, ANSWER_WITHIN)
        currentCoroutineContext().ensureActive()
        return try {
            WireJson.decodeFromJsonElement<Written>(answer)
        } catch (_: SerializationException) {
            throw CloudFailure(CloudFailure.Reason.Refused, code = INVALID)
        }
    }

    private suspend fun read(
        upload: Upload,
        offset: Long,
        length: Int,
    ): ByteArray? {
        val text = upload.text ?: return files.read(upload.place, offset, length)
        val start = offset.toInt()
        return text.copyOfRange(start, start + length)
    }

    private companion object {
        const val AT_ONCE = 2
        const val OPERATION = "attachment.write"

        /** One request can hold a megabyte, which takes a slow phone a minute. */
        val ANSWER_WITHIN = 60.seconds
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
    var mayBeComplete: Boolean,
) {
    private val file = tile.content as? TileContent.File
    private val pasted = tile.content as? TileContent.PastedText

    val text: ByteArray? = pasted?.text?.encodeToByteArray()
    val place: String = file?.place.orEmpty()
    val size: Long = file?.size ?: text?.size?.toLong() ?: 0
    val name: String = (file?.name ?: pasted?.name).orEmpty().ifBlank { "attachment" }
    val mimeType: String = file?.mimeType?.ifBlank { "application/octet-stream" } ?: "text/plain"

    /** Its preview comes later than itself, and doesn't go up. */
    fun isOf(tile: Tile): Boolean {
        val other = tile.content
        if (file == null || other !is TileContent.File) return this.tile.content == other
        return file.copy(preview = null, seconds = null) == other.copy(preview = null, seconds = null)
    }

    var running: Job? = null
    val isRunning: Boolean get() = running != null

    /** Forgets it soon. */
    var leaving: Job? = null

    /** What the workspace said it has. */
    var sent = 0L

    /** Sent after that without an answer, so the workspace may have it, too. */
    var unanswered = false
    var attachment = tile.id
    var digest: String? = null
    var hash: String? = null

    fun acknowledge(offset: Long) {
        sent = offset
        unanswered = false
        if (offset > furthest) {
            furthest = offset
            tries = 0
        }
    }

    /** The workspace has a part of it, or may have. */
    val hasPart: Boolean get() = sent > 0 || unanswered
    var furthest = 0L

    /** By itself, since it last got further. */
    var tries = 0
}

@Serializable
private data class Written(
    val relativePath: String = "",
    val absolutePath: String = "",
    val bytes: Long = -1,
    val pending: Boolean = false,
    val sha256: String? = null,
) {
    /** An answer that doesn't say where the file is can't be sent to an agent. */
    val ready: TileState
        get() {
            if (relativePath.isBlank()) throw CloudFailure(CloudFailure.Reason.Refused, code = INVALID)
            return TileState.Ready(relativePath, absolutePath)
        }
}

private const val INVALID = "ATTACHMENT_INVALID"

private val LinkState.waitsFor: WaitsFor
    get() =
        when (this) {
            LinkState.Open -> WaitsFor.Turn
            LinkState.Asleep -> WaitsFor.Workspace
            LinkState.Closed, LinkState.Opening, LinkState.Refused -> WaitsFor.Connection
        }
