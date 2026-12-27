package build.zeros.composer.share

import android.content.ContentResolver
import android.graphics.Bitmap
import android.net.Uri
import android.util.Size
import androidx.core.graphics.scale
import java.io.IOException
import kotlin.math.min

/**
 * A photo or the start of a film, just large enough for a tile. Android and most apps have one ready, so this is quick
 * also for a large file. Null if there is none.
 */
internal fun ContentResolver.smallPicture(uri: Uri): Bitmap? =
    try {
        loadThumbnail(uri, Size(ASKED, ASKED), null).atMost(SIDE)
    } catch (_: IOException) {
        null
    } catch (_: RuntimeException) {
        // The other app runs its own code here, and Android passes on whatever it throws.
        null
    }

/** What comes can be larger than what was asked for, and a hundred of them have to fit into the memory. */
private fun Bitmap.atMost(side: Int): Bitmap {
    val by = side.toFloat() / min(width, height)
    return if (by < 1) scale((width * by).toInt(), (height * by).toInt()) else this
}

/** The longer side. The shorter one is what fills the tile. */
private const val ASKED = 512
private const val SIDE = 224
