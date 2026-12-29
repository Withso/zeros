package build.zeros.composer.intake

import android.content.ContentResolver
import android.content.Context
import android.database.Cursor
import android.graphics.Bitmap
import android.net.Uri
import android.os.CancellationSignal
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import build.zeros.composer.R
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.time.Duration.Companion.days

/** A file that was looked at, and its tile. */
public class Found internal constructor(
    public val tile: Tile,
    internal val source: Source,
)

/**
 * Takes what a person gives to the app and keeps its own copy in [folder], because the other app may close or delete it
 * at any time. First [look], which is quick and gives every tile its place, then [bring] each one.
 */
public class Intake(
    context: Context,
    private val folder: File,
    private val rules: IntakeRules,
    private val resolver: ContentResolver = context.contentResolver,
    /** For everything that is quick. */
    private val io: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(2),
    /** Another app can take minutes for a file, or never answer, and nothing else should wait for it. */
    private val copying: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(32),
    /** A large photo takes much memory while it is written again. */
    private val finishing: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(2),
) {
    private val context = context.applicationContext

    /** Of the copies that are being made, by their tile. */
    private val inputs = ConcurrentHashMap<String, InputStream>()

    /** Of those that the other app hasn't opened yet. */
    private val openings = ConcurrentHashMap<String, CancellationSignal>()
    private val mutableComing = MutableStateFlow<Set<String>>(emptySet())

    /** All tiles since the app was opened. */
    private val ofThisLaunch: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /** The tiles whose copy isn't there yet. Name, kind and size can still change, so only then an upload can start. */
    public val coming: StateFlow<Set<String>> = mutableComing.asStateFlow()

    /** In the order they were chosen. One that can't go into a message says it at once and is never copied. */
    public suspend fun look(sources: List<Source>): List<Found> =
        withContext(io) {
            sources.map { look(it) }.also { found ->
                val waiting = found.map { it.tile }.filter { it.state == TileState.Waiting }.map { it.id }
                mutableComing.update { it + waiting }
            }
        }

    /** The files can be read until this is closed, also when the screen that got them ends before. */
    internal fun hold(files: List<Source>): Closeable =
        // Those of the panel are lent to the app already.
        HeldFiles(context, files.take(AttachmentPolicy.MAX_COUNT).filter { !it.isOurs && !it.isInPanel }.map { it.uri })

    /** The tile with its own copy and a small picture. Not found, if the other app doesn't give it any more. */
    public suspend fun bring(
        found: Found,
        /** Puts it into the message. It is [coming] until then, or its upload would start with what it was before. */
        arrive: (Tile) -> Unit = {},
    ): Tile =
        try {
            withContext(io) { copied(found) }.also(arrive)
        } finally {
            mutableComing.update { it - found.tile.id }
        }

    private suspend fun copied(found: Found): Tile {
        val tile = found.tile
        if (tile.state != TileState.Waiting) return tile.also { found.source.giveUp() }
        var isHere = false
        return try {
            copy(found).also { isHere = it.state == TileState.Waiting && it.id in coming.value }
        } catch (_: IOException) {
            tile.copy(state = TileState.NotFound)
        } catch (_: RuntimeException) {
            // The other app runs its own code here, and Android passes on whatever it throws.
            currentCoroutineContext().ensureActive()
            tile.copy(state = TileState.NotFound)
        } finally {
            openings -= tile.id
            inputs -= tile.id
            if (!isHere) erase(tile.id)
            found.source.giveUp()
        }
    }

    /** It has no place in the message, so it isn't brought at all. */
    internal suspend fun leaveOut(found: Found) {
        mutableComing.update { it - found.tile.id }
        withContext(io) { found.source.giveUp() }
    }

    private fun Source.giveUp() {
        if (isOurs) resolver.delete(uri, null, null)
    }

    /** Shows the copy in another app. False when the phone has none for it. */
    public fun open(file: TileContent.File): Boolean = context.opens(file)

    /** The tile is gone for good, also while it is still being copied. */
    public suspend fun forget(tileId: String) {
        interrupted.remove(tileId)?.second?.close()
        cancelCopy(tileId)
    }

    internal suspend fun cancelCopy(tileId: String) {
        mutableComing.update { it - tileId }
        withContext(io) {
            // Wakes a copy that waits for the other app.
            openings.remove(tileId)?.cancel()
            inputs.remove(tileId)?.close()
            erase(tileId)
        }
    }

    /** Files of tiles that were taken away shortly before the app was closed. What was added since then always stays. */
    public suspend fun forgetAllBut(tileIds: Set<String>) {
        withContext(io) {
            val old =
                folder
                    .listFiles()
                    .orEmpty()
                    .map { it.name.removeSuffix(PREVIEW) }
                    .toSet()
            (old - tileIds - ofThisLaunch).forEach(::erase)
            // A new one can belong to a camera that is still open.
            val yesterday = System.currentTimeMillis() - 1.days.inWholeMilliseconds
            cameraFolder(context)
                .listFiles()
                .orEmpty()
                .filter { it.lastModified() < yesterday }
                .forEach { it.delete() }
        }
    }

    /** A part of a copy, for its upload. Null if it isn't there. Waits as long as it is still being copied. */
    public suspend fun read(
        place: String,
        offset: Long,
        length: Int,
    ): ByteArray? {
        val file = File(place)
        coming.first { file.parentFile?.name !in it }
        return withContext(io) {
            try {
                RandomAccessFile(file, "r").use {
                    it.seek(offset)
                    ByteArray(length).takeIf { _ -> it.length() >= offset + length }?.also(it::readFully)
                }
            } catch (_: FileNotFoundException) {
                null
            }
        }
    }

    /** "Use as pictures": up to eight tiles with pictures of a film, in their order. None if it can't be read. */
    public suspend fun pictures(film: Tile): List<Tile> {
        val file = film.content as? TileContent.File ?: return emptyList()
        return withContext(io) {
            val job = currentCoroutineContext()
            val pictures = filmPictures(File(file.place), job::ensureActive)
            val ids = pictures.map { newId() }
            try {
                pictures.mapIndexed { index, picture -> filmTile(ids[index], picture, pictureName(file.name, index)) }
            } catch (_: IOException) {
                // The phone is full.
                ids.forEach(::erase)
                emptyList()
            }
        }
    }

    private fun filmTile(
        id: String,
        picture: Bitmap,
        name: String,
    ): Tile {
        val copy = place(id, name)
        write(picture, copy, Bitmap.CompressFormat.JPEG, FILM_PICTURE_QUALITY)
        val content = TileContent.File(copy.name, "image/jpeg", copy.length(), copy.path)
        return Tile(id, content.copy(preview = preview(id, small(copy))))
    }

    private val interrupted = ConcurrentHashMap<String, Pair<Source, Closeable>>()

    internal fun reserve(source: Source): Found {
        val id = newId()
        mutableComing.update { it + id }
        val name = context.getString(R.string.composer_intake_file)
        return Found(Tile(id, TileContent.File(name, UNKNOWN, 0, File(File(folder, id), name).path)), source)
    }

    internal suspend fun inspect(pending: Found): Found = withContext(copying) { look(pending.source, pending.tile.id) }

    internal fun interrupt(pending: Found) {
        interrupted[pending.tile.id] = pending.source to hold(listOf(pending.source))
        mutableComing.update { it - pending.tile.id }
    }

    internal fun retry(id: String): Source? = interrupted[id]?.first

    internal fun releaseImports() {
        interrupted.values.forEach { it.second.close() }
        interrupted.clear()
    }

    private fun look(
        source: Source,
        id: String = newId(),
    ): Found {
        val facts = facts(source)
        val name = facts?.name ?: context.getString(R.string.composer_intake_file)
        val kind = facts?.mimeType ?: UNKNOWN
        val size = facts?.size ?: 0
        val state =
            when {
                facts == null -> TileState.NotFound
                size > rules.mostBytes -> TileState.TooLarge
                !rules.allows(name, kind) -> TileState.NotAllowed
                else -> TileState.Waiting
            }
        return Found(Tile(id, TileContent.File(name, kind, size, File(File(folder, id), name).path), state), source)
    }

    private class Facts(
        val name: String,
        val mimeType: String,
        val size: Long,
    )

    /** Null if the other app doesn't let this one read it. */
    private fun facts(source: Source): Facts? {
        if (!source.uri.isFile || (!source.isOurs && isOwn(source.uri))) return null
        try {
            var name: String? = null
            var size: Long? = null
            val columns = arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
            resolver.query(source.uri, columns, null, null, null)?.use {
                if (it.moveToFirst()) {
                    name = it.column(OpenableColumns.DISPLAY_NAME)?.let(it::getString)
                    size = it.column(OpenableColumns.SIZE)?.let(it::getLong)
                }
            }
            val clean = cleanName(name.orEmpty())
            val kind = kind(clean, resolver.getType(source.uri))
            return Facts(named(clean, kind), kind, size ?: 0)
        } catch (_: RuntimeException) {
            // As in bring: another app's code.
            return null
        }
    }

    private fun Cursor.column(name: String): Int? = getColumnIndex(name).takeIf { it >= 0 && !isNull(it) }

    /**
     * Another app could name a private file of this one, and it would end up in the workspace. What a person shared from
     * a chat isn't private any more, and only who got it knows its address.
     */
    private fun isOwn(uri: Uri): Boolean {
        val authority = uri.authority.orEmpty().substringAfterLast('@')
        if (uri.authority == context.packageName + SHARED) return false
        return context.packageManager.resolveContentProvider(authority, 0)?.packageName == context.packageName
    }

    private fun kind(
        name: String,
        given: String?,
    ): String {
        val isExact = given != null && given != UNKNOWN && '*' !in given
        val byName = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
        return given.takeIf { isExact } ?: byName ?: UNKNOWN
    }

    /** Pictures and films without a name are called what they are. */
    private fun named(
        name: String,
        kind: String,
    ): String {
        val word =
            when {
                kind.isPhoto -> R.string.composer_intake_photo
                kind.isFilm -> R.string.composer_intake_video
                name.isEmpty() -> R.string.composer_intake_file
                else -> return name
            }
        val base = if (saysNothing(name)) context.getString(word) else name.substringBeforeLast('.')
        val ending = name.substringAfterLast('.', "").ifEmpty { ending(kind) } ?: return base
        return "$base.$ending"
    }

    private fun ending(kind: String): String? =
        if (kind == UNKNOWN) null else MimeTypeMap.getSingleton().getExtensionFromMimeType(kind)

    private suspend fun copy(found: Found): Tile {
        val part = place(found.tile.id, PART)
        val tooLarge = withContext(copying) { fetch(found, part) }
        return tooLarge ?: withContext(finishing) { finish(found, part) }
    }

    /**
     * Under a name of its own until it is whole, so a copy that was cut off never looks like the file. Gives the tile
     * only if it is too large.
     */
    private suspend fun fetch(
        found: Found,
        part: File,
    ): Tile? {
        val tile = found.tile
        val opening = CancellationSignal()
        openings[tile.id] = opening
        if (tile.id !in coming.value) throw FileNotFoundException()
        val input =
            resolver.openAssetFileDescriptor(found.source.uri, "r", opening)?.createInputStream()
                ?: throw FileNotFoundException()
        inputs[tile.id] = input
        openings -= tile.id
        input.use { from ->
            part.outputStream().use { to ->
                val buffer = ByteArray(BUFFER)
                var size = 0L
                while (true) {
                    currentCoroutineContext().ensureActive()
                    if (tile.id !in coming.value) throw FileNotFoundException()
                    val read = from.read(buffer)
                    if (read < 0) break
                    size += read
                    if (size > rules.mostBytes) {
                        val content = (tile.content as TileContent.File).copy(size = size)
                        return tile.copy(content = content, state = TileState.TooLarge)
                    }
                    to.write(buffer, 0, read)
                }
            }
        }
        inputs -= tile.id
        return null
    }

    private fun finish(
        found: Found,
        part: File,
    ): Tile {
        val tile = found.tile
        val isExact = found.source.isExact
        var content = tile.content as TileContent.File

        fun rename(
            name: String,
            kind: String,
        ) {
            content = content.copy(name = name, mimeType = kind, place = place(tile.id, name).path)
        }
        val real = if (isExact) null else pictureKind(part, content.mimeType)
        if (real != null) {
            rename(named(content.name, real), real)
            if (!rules.allows(content.name, real)) return tile.copy(content = content, state = TileState.NotAllowed)
        }
        if (content.mimeType.isFilm && !isExact) removePlaceOfFilm(part)
        if (content.mimeType.isPhoto && !isExact) {
            val hasPlace = !removePlace(part)
            if (hasPlace || isUnreadable(content.mimeType)) {
                val jpeg = place(tile.id, JPEG)
                if (writeAsJpeg(part, jpeg)) {
                    jpeg.renameTo(part)
                    rename(content.name.substringBeforeLast('.') + ".jpg", "image/jpeg")
                } else if (hasPlace) {
                    return tile.copy(state = TileState.NotAllowed)
                }
            }
        }
        val whole = File(content.place)
        if (!part.renameTo(whole)) throw IOException("Not renamed")
        val film = if (content.mimeType.isFilm) filmFacts(whole) else null
        val picture = if (content.mimeType.isPhoto) small(whole) else film?.first
        return tile.copy(
            content = content.copy(size = whole.length(), preview = preview(tile.id, picture), seconds = film?.seconds),
        )
    }

    private fun preview(
        id: String,
        picture: Bitmap?,
    ): String? {
        if (picture == null) return null
        val file = File(folder, id + PREVIEW)
        write(picture, file, Bitmap.CompressFormat.WEBP_LOSSY, PREVIEW_QUALITY)
        return file.path
    }

    private fun place(
        id: String,
        name: String,
    ): File = File(folder, id).apply { mkdirs() }.resolve(name)

    /** The way the workspace knows files, too. */
    private fun newId() = UUID.randomUUID().toString().also(ofThisLaunch::add)

    // Cancellation and the abandoned copy can both try to walk the same directory.
    @Synchronized
    private fun erase(id: String) {
        File(folder, id).deleteRecursively()
        File(folder, id + PREVIEW).delete()
    }

    private companion object {
        /** What the chat lends to other apps, as the manifest of the app names it. */
        const val SHARED = ".shared"
        const val UNKNOWN = "application/octet-stream"
        const val PREVIEW = ".webp"
        const val PART = "part~"
        const val JPEG = "jpeg~"
        const val BUFFER = 256 * 1024
        const val PREVIEW_QUALITY = 80
        const val FILM_PICTURE_QUALITY = 85
    }
}

internal val String.isPhoto: Boolean get() = startsWith("image/")
internal val String.isFilm: Boolean get() = startsWith("video/")
