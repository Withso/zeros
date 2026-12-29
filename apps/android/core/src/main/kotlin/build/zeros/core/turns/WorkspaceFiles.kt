package build.zeros.core.turns

import build.zeros.core.CloudFailure
import build.zeros.core.CloudFailure.Reason
import build.zeros.core.WorkspaceRepository
import build.zeros.core.link.LinkProtocol
import build.zeros.core.link.LinkState
import build.zeros.core.link.WorkspaceLink
import build.zeros.core.link.request
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.Base64
import kotlin.time.Duration.Companion.seconds

/** What came of asking a workspace for a file. */
public sealed interface FileAnswer {
    public data class Words(
        val text: String,
        /** In bytes, as it lies in the workspace. */
        val size: Long,
    ) : FileAnswer

    /** Everything in the file, as it is. */
    public class Bytes(
        public val bytes: ByteArray,
    ) : FileAnswer

    /** There are no words in it. Its bytes can be had. */
    public data object Foreign : FileAnswer

    public data object Missing : FileAnswer

    /** For a phone, or for the workspace itself. */
    public data object TooLarge : FileAnswer

    /** The workspace doesn't run. */
    public data object Asleep : FileAnswer

    /** It couldn't be read, or the workspace couldn't be reached. */
    public data object Failed : FileAnswer
}

/**
 * The files of a workspace, read over its [link]. Agents write paths from the folder they work in: with several
 * [repositories] that is the folder around them, but the workspace wants to know which one is meant.
 */
public class WorkspaceFiles(
    private val link: WorkspaceLink,
    repositories: List<WorkspaceRepository> = emptyList(),
) {
    private val folders: Map<String, String> =
        if (repositories.size < 2) {
            emptyMap()
        } else {
            repositories
                .mapNotNull { one -> one.checkoutPath?.let { it.substringAfterLast('/') to one.repository } }
                .toMap()
        }

    /** The folder around the repositories, with a slash at its end. */
    private val around: String =
        repositories
            .firstNotNullOfOrNull { it.checkoutPath }
            ?.substringBeforeLast('/')
            .orEmpty() + "/"

    /** The server cuts a phone off that lets too much wait for it. */
    private val turns = Semaphore(MOST_AT_ONCE)

    /** Never gives [FileAnswer.Bytes]. */
    public suspend fun words(path: String): FileAnswer {
        val place = placeOf(path) ?: return FileAnswer.Missing
        return answer { wordsIn(read(place)) }
    }

    /** The words at [path], and again as soon as the workspace can be reached if it couldn't. */
    public fun follow(path: String): Flow<FileAnswer> =
        flow {
            while (true) {
                val answer = words(path)
                emit(answer)
                val isOver = answer != FileAnswer.Asleep && answer != FileAnswer.Failed
                if (isOver || link.state.value == LinkState.Open) return@flow
                link.state.first { it == LinkState.Open }
            }
        }

    /** Never gives [FileAnswer.Words], also not for a file that has some. */
    public suspend fun bytes(path: String): FileAnswer {
        val place = placeOf(path) ?: return FileAnswer.Missing
        return answer {
            try {
                bytesIn(read(place), place)
            } catch (failure: CloudFailure) {
                // Somebody wrote to it halfway.
                if (failure.code != CHANGED) throw failure
                bytesIn(read(place), place)
            }
        }
    }

    private suspend fun read(place: JsonObject): JsonObject? {
        // Otherwise a picture comes in one piece, and a large one doesn't fit through the link.
        val inParts = "streamMedia" to JsonPrimitive(true)
        return ask("file.read", JsonObject(place + inParts))
    }

    private fun wordsIn(file: JsonObject?): FileAnswer {
        val text = file?.get("content").string
        val size = file?.fileSize
        return when (file?.get("kind").string) {
            "text" -> {
                if (text == null) FileAnswer.Failed else FileAnswer.Words(text, size ?: text.utf8Size)
            }

            "too-large" -> {
                if (size != null && size <= LARGEST &&
                    file["media"].fields != null
                ) {
                    FileAnswer.Foreign
                } else {
                    FileAnswer.TooLarge
                }
            }

            "image", "video", "binary" -> {
                if (size != null &&
                    size > LARGEST
                ) {
                    FileAnswer.TooLarge
                } else {
                    FileAnswer.Foreign
                }
            }

            else -> {
                file.failure
            }
        }
    }

    private suspend fun bytesIn(
        file: JsonObject?,
        place: JsonObject,
    ): FileAnswer {
        val text = file?.get("content").string
        if (text != null) return FileAnswer.Bytes(text.encodeToByteArray())
        val version = file?.get("media").fields?.words("version")
        val size = file?.fileSize
        return when {
            version == null || size == null -> file.failure
            size > LARGEST -> FileAnswer.TooLarge
            else -> partsOf(place, version, size.toInt())?.let(FileAnswer::Bytes) ?: FileAnswer.Failed
        }
    }

    /** Null if the workspace gives something else than it was asked for. */
    private suspend fun partsOf(
        place: JsonObject,
        version: String,
        size: Int,
    ): ByteArray? {
        val whole = ByteArray(size)
        var here = 0
        while (here < size) {
            val length = minOf(size - here, PART)
            val range =
                mapOf(
                    "version" to JsonPrimitive(version),
                    "offset" to JsonPrimitive(here),
                    "length" to JsonPrimitive(length),
                )
            val part = ask("file.readRange", JsonObject(place + range))?.get("base64").string?.let(::decoded)
            if (part?.size != length) return null
            part.copyInto(whole, here)
            here += length
        }
        return whole
    }

    private suspend fun ask(
        operation: String,
        fields: JsonObject,
    ): JsonObject? = turns.withPermit { link.request(operation, fields, PATIENCE) }.fields

    /** What the workspace needs to find [path]. Null if it lies in none of the repositories. */
    private fun placeOf(path: String): JsonObject? {
        if (folders.isEmpty()) return place(path)
        val inside = path.removePrefix(around).removePrefix("./")
        val folder = inside.substringBefore('/')
        val rest = inside.substringAfter('/', "")
        val repository = folders[folder]
        return when {
            rest.isEmpty() -> null
            folder == ".context" -> place(inside, "project" to JsonPrimitive(true))
            repository != null -> place(rest, "repository" to JsonPrimitive(repository))
            else -> null
        }
    }

    private companion object {
        const val MOST_AT_ONCE = 2

        /** In bytes. A picture that a phone takes has less. */
        const val LARGEST = 25_000_000L

        /** In bytes. The workspace gives twice as much at once, but a slow line has to get it within [PATIENCE]. */
        const val PART = 512 * 1024

        /** As on the Mac. */
        val PATIENCE = 25.seconds

        const val CHANGED = "FILE_CHANGED"
        const val GONE = "file no longer exists on disk"

        fun place(
            path: String,
            vararg more: Pair<String, JsonPrimitive>,
        ) = JsonObject(mapOf("path" to JsonPrimitive(path)) + more)

        val JsonObject.fileSize: Long? get() = this["bytes"].whole?.takeIf { it >= 0 }

        val String.utf8Size: Long get() = encodeToByteArray().size.toLong()

        val JsonObject?.failure: FileAnswer
            get() =
                when {
                    this?.get("kind").string == "too-large" -> FileAnswer.TooLarge
                    this?.get("error").string == GONE -> FileAnswer.Missing
                    else -> FileAnswer.Failed
                }

        fun decoded(base64: String): ByteArray? =
            try {
                Base64.getDecoder().decode(base64)
            } catch (_: IllegalArgumentException) {
                null
            }

        suspend fun answer(read: suspend () -> FileAnswer): FileAnswer =
            try {
                read()
            } catch (failure: CloudFailure) {
                when {
                    failure.code == LinkProtocol.NOT_RUNNING -> FileAnswer.Asleep
                    failure.reason == Reason.Unreadable -> FileAnswer.TooLarge
                    else -> FileAnswer.Failed
                }
            }
    }
}
