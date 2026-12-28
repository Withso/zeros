package build.zeros.core.composer

import build.zeros.core.CloudFailure
import build.zeros.core.link.LinkFrame
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.IOException
import java.security.MessageDigest
import java.util.Base64
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes

/** Takes files as the worker of a workspace does, and can lose requests and answers. */
internal class FakeWorkspace(
    private val scope: CoroutineScope,
) : WorkspaceLink {
    override val state = MutableStateFlow(LinkState.Open)
    override val frames: Flow<LinkFrame> = emptyFlow()

    private class Part(
        val attachment: String,
        val total: Long,
        val hash: String?,
    ) {
        var bytes = byteArrayOf()
        var forgetting: Job? = null
    }

    var retention = 5.minutes
    var checked = true
    var confirmsChecksum = false
    val uploadIds = mutableListOf<String>()
    val offsets = mutableListOf<Long>()
    private val completed = mutableSetOf<String>()
    private val parts = mutableMapOf<String, Part>()

    /** What arrived whole, by its path. */
    val files = mutableMapOf<String, ByteArray>()

    /** Every request in short, such as `film 0+4`. */
    val asked = mutableListOf<String>()

    /** What happens to the next requests. After them, all is well. */
    val troubles = ArrayDeque<Trouble>()

    /** Completes before anything is answered. */
    var answers: CompletableDeferred<Unit> = CompletableDeferred(Unit)

    enum class Trouble { None, LostRequest, LostAnswer, Refused }

    /** Whether it names the place of a file that arrived. */
    var saysWhere = true

    val partCount: Int get() = parts.size

    /** Its machine started again. */
    fun restart(): Unit = parts.keys.toList().forEach(::forget)

    override suspend fun send(
        type: String,
        fields: JsonObject,
    ): Unit = throw AssertionError("Every upload has an answer")

    override suspend fun ask(
        type: String,
        fields: JsonObject,
        timeout: Duration,
    ): JsonElement {
        check(type == "WORKSPACE_REQUEST" && fields.text("op") == "attachment.write")
        return write(fields.getValue("params").jsonObject)
    }

    private suspend fun write(params: JsonObject): JsonElement {
        if (state.value != LinkState.Open) throw AssertionError("Nothing is sent while it is ${state.value}")
        val trouble = troubles.removeFirstOrNull() ?: Trouble.None
        asked += short(params)
        if (trouble == Trouble.LostRequest) throw CloudFailure(CloudFailure.Reason.Unreachable)
        if (trouble == Trouble.Refused) {
            params["uploadId"]?.let { forget(it.jsonPrimitive.content) }
            refuse("WORKSPACE_ERROR")
        }
        val answer = runCatching { answer(params) }
        answers.await()
        if (trouble == Trouble.LostAnswer) throw CloudFailure(CloudFailure.Reason.Unreachable)
        return answer.getOrThrow()
    }

    private fun answer(params: JsonObject): JsonElement {
        check(params.text("workspaceId") == WORKSPACE && params.text("mimeType").isNotEmpty())
        val attachment = params.text("attachmentId")
        val path = ".context/attachments/$attachment/${AttachmentPolicy.safeFilename(params.text("filename"))}"
        if (params.flag("resolve")) return done(path, files[path] ?: refuse("ATTACHMENT_UNAVAILABLE"))
        val upload = params.text("uploadId")
        val resume = params["resume"]?.jsonObject
        val hash = resume?.text("sha256")
        if (resume != null) {
            if (!checked) refuse("CLOUD_V2_UNSUPPORTED")
            check("base64" !in params)
            if (resume.flag("probe")) {
                if (upload in completed) {
                    files[path]?.let {
                        if (it.checksum() != hash) refuse(INVALID)
                        return done(path, it)
                    }
                }
                return buildJsonObject {
                    put("pending", true)
                    put("bytes", parts[upload]?.bytes?.size ?: 0)
                }
            }
        }
        if (params.flag("abort")) {
            forget(upload)
            return buildJsonObject { put("pending", true) }
        }
        val offset = params.getValue("offset").jsonPrimitive.long
        val total = params.getValue("totalBytes").jsonPrimitive.long
        uploadIds += upload
        offsets += offset
        val bytes = Base64.getDecoder().decode(resume?.text("chunk") ?: params.text("base64"))
        val known = parts[upload]
        if (known == null && (offset != 0L || parts.size == MOST_PARTS)) refuse(INVALID)
        val part = known ?: Part(attachment, total, hash).also { parts[upload] = it }
        if (part.hash != hash || part.attachment != attachment || part.total != total ||
            part.bytes.size.toLong() != offset
        ) {
            refuse(INVALID)
        }
        if (offset > 0 && bytes.isEmpty()) refuse(INVALID)
        part.bytes += bytes
        part.forgetting?.cancel()
        if (part.bytes.size < total) {
            part.forgetting =
                scope.launch {
                    delay(retention)
                    forget(upload)
                }
            return buildJsonObject {
                put("absolutePath", "")
                put("relativePath", "")
                put("bytes", part.bytes.size)
                put("pending", true)
            }
        }
        forget(upload)
        if (hash != null && part.bytes.checksum() != hash) refuse(INVALID)
        if (path in files) refuse(INVALID)
        files[path] = part.bytes
        if (hash != null) {
            completed += upload
            scope.launch {
                delay(retention)
                completed -= upload
            }
        }
        return done(path, part.bytes)
    }

    private fun ByteArray.checksum() = MessageDigest.getInstance("SHA-256").digest(this).toHexString()

    private fun done(
        path: String,
        bytes: ByteArray,
    ) = buildJsonObject {
        put("absolutePath", if (saysWhere) "$TOP/$path" else "")
        put("relativePath", if (saysWhere) path else "")
        put("mimeType", "ignored")
        put("bytes", bytes.size)
        if (confirmsChecksum) put("sha256", bytes.checksum())
    }

    private fun forget(upload: String) {
        parts.remove(upload)?.forgetting?.cancel()
    }

    private fun refuse(code: String): Nothing = throw CloudFailure(CloudFailure.Reason.Refused, code = code)

    private fun short(params: JsonObject): String {
        val name = params.text("attachmentId")
        return when {
            params["resume"]?.jsonObject?.flag("probe") == true -> "$name?"

            params.flag("resolve") -> "$name?"

            params.flag("abort") -> "$name ×"

            else -> "$name ${params.text(
                "offset",
            )}+${Base64.getDecoder().decode(params["resume"]?.jsonObject?.text("chunk") ?: params.text("base64")).size}"
        }
    }

    private fun JsonObject.text(name: String) = getValue(name).jsonPrimitive.content

    private fun JsonObject.flag(name: String) = get(name)?.jsonPrimitive?.boolean == true

    companion object {
        const val WORKSPACE = "44444444-4444-4444-8444-444444444444"
        const val TOP = "/home/user/example/zeros"
        private const val INVALID = "ATTACHMENT_INVALID"
        private const val MOST_PARTS = 4
    }
}

/** The files of tiles on a phone, by their place. */
internal class FakeFiles : TileFiles {
    val places = mutableMapOf<String, ByteArray>()

    /** How many of the next reads fail. */
    var failures = 0

    override suspend fun read(
        place: String,
        offset: Long,
        length: Int,
    ): ByteArray? {
        if (failures-- > 0) throw IOException()
        val bytes = places[place] ?: return null
        val end = offset.toInt() + length
        return if (end > bytes.size) null else bytes.copyOfRange(offset.toInt(), end)
    }

    /** A new file with a tile for it. */
    fun tile(
        id: String,
        size: Int = 10,
    ): Tile {
        places["/files/$id"] = ByteArray(size) { (it * 7 + id.first().code).toByte() }
        return Tile(id, TileContent.File("$id.bin", "", size.toLong(), "/files/$id"))
    }
}
