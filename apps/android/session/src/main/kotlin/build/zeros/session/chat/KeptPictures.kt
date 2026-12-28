package build.zeros.session.chat

import android.util.Base64
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.withContext

/** What was drawn last, so that a picture is there at once when the person comes back to it. */
internal class DrawnPictures(
    private val scope: CoroutineScope,
) : LruCache<DrawnPictures.Key, ImageBitmap>(MOST_KEPT) {
    override fun sizeOf(
        key: Key,
        value: ImageBitmap,
    ): Int = value.asAndroidBitmap().allocationByteCount

    private class Download(
        val bytes: Deferred<ByteArray?>,
    ) {
        var readers = 0
    }

    private val downloads = mutableMapOf<String, Download>()

    /** Rows on screen share a photo download until the last one leaves. */
    suspend fun portrait(
        sources: ChatSources,
        address: String,
    ): ByteArray? {
        if (address.startsWith("data:image/")) return sources.bytesOf(address)
        if (!address.startsWith("https://")) return null
        val download = downloads.getOrPut(address) { Download(scope.async { sources.portrait(address) }) }
        download.readers++
        try {
            return download.bytes.await()
        } finally {
            if (--download.readers == 0) {
                downloads.remove(address)
                download.bytes.cancel()
            }
        }
    }

    data class Key(
        val owner: Any,
        val address: String,
        val side: Int,
    )
}

/** Gets the pictures from the [sources] that aren't [drawn] yet. */
internal class KeptPictures(
    private val sources: ChatSources,
    private val drawn: DrawnPictures,
    /** A smaller one to show when the file at an address can't be read. */
    private val instead: (address: String) -> String?,
) : Pictures {
    private object Portrait

    override val portraits: Pictures = Pictures { address, side -> load(Portrait, address, side) }

    override suspend fun load(
        address: String,
        side: Int,
    ): ImageBitmap? = load(owner = "", address, side)

    /** The pictures of one message, step or page. An agent may write a file again and show it in the next one. */
    fun of(owner: Any): Pictures = Pictures { address, side -> load(owner, address, side) }

    private suspend fun load(
        owner: Any,
        address: String,
        side: Int,
    ): ImageBitmap? {
        val key = DrawnPictures.Key(owner, address, side)
        drawn[key]?.let { return it }
        val bytes = if (owner === Portrait) drawn.portrait(sources, address) else sources.bytesOf(address)
        val whole = bytes?.let { decodePicture(it, side) }
        if (whole != null) drawn.put(key, whole)
        if (whole != null || owner === Portrait) return whole
        return instead(address)?.let { sources.bytesOf(it) }?.let { decodePicture(it, side) }
    }
}

/** The file of a picture, which can also be written into its address, as in `data:image/png;base64,iVBOR…`. */
internal suspend fun ChatSources.bytesOf(address: String): ByteArray? {
    if (!address.startsWith("data:")) return address.ifEmpty { null }?.let { bytes(it) }
    val comma = address.indexOf(',')
    if (comma < 0 || !address.substring(0, comma).endsWith(";base64", ignoreCase = true)) return null
    return withContext(Dispatchers.Default) {
        try {
            Base64.decode(address.substring(comma + 1), Base64.DEFAULT)
        } catch (_: IllegalArgumentException) {
            null
        }
    }
}

/** In bytes, about ten pictures as large as the screen. */
private const val MOST_KEPT = 96 * 1024 * 1024
