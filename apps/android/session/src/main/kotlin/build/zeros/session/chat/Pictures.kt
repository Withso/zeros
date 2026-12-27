package build.zeros.session.chat

import android.graphics.ImageDecoder
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.produceState
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.nio.ByteBuffer

/** Gets the pictures of a chat. */
public fun interface Pictures {
    /** Member photos have stricter download rules than pictures in answers. */
    public val portraits: Pictures get() = this

    /** The picture at an address, not much larger than [side] pixels, or nothing if there is none. */
    public suspend fun load(
        address: String,
        side: Int,
    ): ImageBitmap?
}

/** A picture on its way to the screen. */
internal sealed interface Drawn {
    data object Loading : Drawn

    data object Missing : Drawn

    data class Ready(
        val image: ImageBitmap,
    ) : Drawn
}

@Composable
internal fun rememberDrawn(
    address: String,
    side: Int,
    pictures: Pictures,
    /** Another number tries again. */
    tries: Int = 0,
): State<Drawn> =
    produceState<Drawn>(Drawn.Loading, address, side, pictures, tries) {
        value = Drawn.Loading
        value = pictures.load(address, side)?.let(Drawn::Ready) ?: Drawn.Missing
    }

/** The picture in a file, made smaller where it is longer than [side] pixels. Nothing for a file that is none. */
internal suspend fun decodePicture(
    bytes: ByteArray,
    side: Int,
): ImageBitmap? =
    withContext(Dispatchers.Default) {
        try {
            ImageDecoder
                .decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
                    val width = info.size.width
                    val height = info.size.height
                    // Some files need the memory of the whole picture before it is made smaller.
                    if (width.toLong() * height > MOST_PIXELS) throw IOException("The picture is too large")
                    val longest = maxOf(width, height)
                    if (longest > side) {
                        decoder.setTargetSize(
                            (width.toLong() * side / longest).toInt().coerceAtLeast(1),
                            (height.toLong() * side / longest).toInt().coerceAtLeast(1),
                        )
                    }
                }.asImageBitmap()
        } catch (_: IOException) {
            null
        }
    }

private const val MOST_PIXELS = 100_000_000L
