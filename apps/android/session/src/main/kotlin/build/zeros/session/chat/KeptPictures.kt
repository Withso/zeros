package build.zeros.session.chat

import android.util.Base64
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Keeps what was drawn last, so that a picture is there at once when the person comes back to it. */
internal class KeptPictures(
    private val sources: ChatSources,
    /** A smaller one to show when the file at an address can't be read. */
    private val instead: (address: String) -> String?,
) : Pictures {
    private val kept =
        object : LruCache<Key, ImageBitmap>(MOST_KEPT) {
            override fun sizeOf(
                key: Key,
                value: ImageBitmap,
            ): Int = value.asAndroidBitmap().allocationByteCount
        }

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
        val key = Key(owner, address, side)
        kept[key]?.let { return it }
        val whole = sources.bytesOf(address)?.let { decodePicture(it, side) }
        if (whole != null) kept.put(key, whole)
        return whole ?: instead(address)?.let { sources.bytesOf(it) }?.let { decodePicture(it, side) }
    }

    private data class Key(
        val owner: Any,
        val address: String,
        val side: Int,
    )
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
