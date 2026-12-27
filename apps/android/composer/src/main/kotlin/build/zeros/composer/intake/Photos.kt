package build.zeros.composer.intake

import android.graphics.Bitmap
import android.graphics.ImageDecoder
import androidx.exifinterface.media.ExifInterface
import java.io.File
import java.io.IOException
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** A photo from an iPhone or a newer camera. No agent in the cloud can open these. */
internal fun isUnreadable(mimeType: String): Boolean =
    mimeType.substringBefore("-sequence") in setOf("image/heic", "image/heif", "image/avif")

/** Writes [photo] again as a JPEG, upright and without what the camera noted. False if this phone can't open it. */
internal fun writeAsJpeg(
    photo: File,
    jpeg: File,
): Boolean {
    val picture =
        decode(photo) { width, height -> sqrt(MOST_PIXELS / (width.toDouble() * height)) } ?: return false
    write(picture, jpeg, Bitmap.CompressFormat.JPEG, PHOTO_QUALITY)
    return true
}

/**
 * Takes out where a photo was made, as the iPhone does. The picture itself stays the same to the last bit. Android's
 * own photo window does this already; a camera or another app may not. False if the place is still in it, because only
 * the notes of a JPEG, a PNG and a WebP can be written again.
 */
internal fun removePlace(photo: File): Boolean {
    val notes =
        try {
            ExifInterface(photo)
        } catch (_: IOException) {
            // A kind of picture without such notes.
            return true
        }
    val inExif = PLACE.filter(notes::hasAttribute)
    val inXmp = notes.getAttributeBytes(ExifInterface.TAG_XMP)?.decodeToString()?.contains("GPS") == true
    if (inExif.isEmpty() && !inXmp) return true
    inExif.forEach { notes.setAttribute(it, null) }
    if (inXmp) notes.setAttribute(ExifInterface.TAG_XMP, null)
    return try {
        notes.saveAttributes()
        true
    } catch (_: IOException) {
        false
    }
}

/**
 * Upright, whatever the camera noted, and just large enough to fill a tile with its shorter side. Null for a file that
 * is no picture.
 */
internal fun small(photo: File): Bitmap? =
    decode(photo) { width, height -> min(SMALL / min(width, height), MOST_SMALL / max(width, height)) }

/** Upright, too, and no larger than a phone can show. */
internal fun large(photo: File): Bitmap? = decode(photo) { width, height -> MOST_LARGE / max(width, height) }

internal fun write(
    picture: Bitmap,
    file: File,
    format: Bitmap.CompressFormat,
    quality: Int,
) {
    file.outputStream().use { if (!picture.compress(format, quality, it)) throw IOException("Not written") }
}

/** [scale] gets the width and the height. A picture never gets larger. */
private fun decode(
    photo: File,
    scale: (Int, Int) -> Double,
): Bitmap? =
    try {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(photo)) { decoder, info, _ ->
            val by = scale(info.size.width, info.size.height)
            if (by < 1) {
                decoder.setTargetSize(
                    (info.size.width * by).toInt().coerceAtLeast(1),
                    (info.size.height * by).toInt().coerceAtLeast(1),
                )
            }
            // It gets written to a file, which a picture in the memory of the screen can't be.
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            // A photo with a missing end shows what there is.
            decoder.setOnPartialImageListener { true }
        }
    } catch (_: IOException) {
        null
    }

private val PLACE =
    (
        "VersionID LatitudeRef Latitude LongitudeRef Longitude AltitudeRef Altitude TimeStamp Satellites Status " +
            "MeasureMode DOP SpeedRef Speed TrackRef Track ImgDirectionRef ImgDirection MapDatum DestLatitudeRef " +
            "DestLatitude DestLongitudeRef DestLongitude DestBearingRef DestBearing DestDistanceRef DestDistance " +
            "ProcessingMethod AreaInformation DateStamp Differential HPositioningError"
    ).split(' ').map { "GPS$it" }

private const val PHOTO_QUALITY = 92
private const val SMALL = 256.0
private const val MOST_SMALL = 1024.0
private const val MOST_LARGE = 4096.0

/** More would take more memory than some phones have. */
private const val MOST_PIXELS = 50_000_000
