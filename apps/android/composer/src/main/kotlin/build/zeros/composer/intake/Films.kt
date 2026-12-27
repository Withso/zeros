package build.zeros.composer.intake

import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.os.SystemClock
import java.io.File
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

internal class FilmFacts(
    val first: Bitmap?,
    val seconds: Int?,
)

/** Null for a file that is no film, or one this phone can't play. */
internal fun filmFacts(file: File): FilmFacts? =
    openFilm(file) { film ->
        val seconds = film.length?.let { (it / 1000.0).roundToInt() }
        FilmFacts(film.at(0, SMALL_EDGE), seconds)
    }

/**
 * Up to eight pictures that tell what happens in a film, for agents that can't watch one. A long film that is slow to
 * read gives what it can in some seconds. [isWanted] is asked again and again.
 */
internal fun filmPictures(
    file: File,
    isWanted: () -> Unit,
): List<Bitmap> =
    openFilm(file) { film ->
        fun <T> inTime(
            moments: List<Long>,
            look: (Long) -> T?,
        ): List<T> {
            val end = SystemClock.elapsedRealtime() + LONGEST_LOOK
            return moments
                .asSequence()
                .takeWhile { SystemClock.elapsedRealtime() < end }
                .onEach { isWanted() }
                .mapNotNull(look)
                .toList()
        }
        val length = film.length ?: 0
        val looks = inTime(timesToLook(length)) { at -> film.at(at, TINY_EDGE)?.let { FilmLook(at, brightness(it)) } }
        inTime(pickMoments(length, looks)) { film.at(it, min(film.edge, LARGE_EDGE)) }
    }.orEmpty()

/** As the eye weighs the colors. */
private fun brightness(picture: Bitmap): IntArray {
    val pixels = IntArray(picture.width * picture.height)
    picture.getPixels(pixels, 0, picture.width, 0, 0, picture.width, picture.height)
    return IntArray(pixels.size) {
        val pixel = pixels[it]
        ((pixel shr 16 and 0xFF) * 299 + (pixel shr 8 and 0xFF) * 587 + (pixel and 0xFF) * 114 + 500) / 1000
    }
}

private fun <T> openFilm(
    file: File,
    look: (MediaMetadataRetriever) -> T,
): T? =
    MediaMetadataRetriever().use {
        try {
            it.setDataSource(file.path)
            look(it)
        } catch (_: RuntimeException) {
            // Android throws several kinds of them for a file that is no film.
            null
        }
    }

/** In milliseconds. */
private val MediaMetadataRetriever.length: Long?
    get() = number(MediaMetadataRetriever.METADATA_KEY_DURATION)

/** The longer side. */
private val MediaMetadataRetriever.edge: Int
    get() =
        max(
            number(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH) ?: 0,
            number(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT) ?: 0,
        ).toInt().takeIf { it > 0 } ?: LARGE_EDGE

private fun MediaMetadataRetriever.number(key: Int): Long? = extractMetadata(key)?.toLongOrNull()

/**
 * The whole picture, with its longer side as long as [edge]. Android's own decoder can be some pictures late. That is no
 * loss in the middle of a film, but a recording of the screen has few pictures and would lose its start. So the first
 * one is asked for as a sync picture, which is never late.
 */
private fun MediaMetadataRetriever.at(
    moment: Long,
    edge: Int,
): Bitmap? {
    val option = if (moment == 0L) MediaMetadataRetriever.OPTION_CLOSEST_SYNC else MediaMetadataRetriever.OPTION_CLOSEST
    return getScaledFrameAtTime(moment * 1000, option, edge, edge)
}

private const val TINY_EDGE = 32
private const val SMALL_EDGE = 384
private const val LARGE_EDGE = 1280
private const val LONGEST_LOOK = 5_000L
