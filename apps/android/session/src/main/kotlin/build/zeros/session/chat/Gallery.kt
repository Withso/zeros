package build.zeros.session.chat

import android.content.ContentResolver
import android.content.ContentValues
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore.Images.Media
import java.io.IOException

/** The person's own pictures. One is there in steps, so that no other app sees half of it. */
internal interface Gallery<Place : Any> {
    /** Null without a place for it. */
    fun begin(
        name: String,
        type: String,
    ): Place?

    fun write(
        place: Place,
        bytes: ByteArray,
    )

    /** Lets other apps see it. False if they still don't. */
    fun show(place: Place): Boolean

    fun remove(place: Place)
}

/** False if that isn't possible. Then nothing of it stays. */
internal fun <Place : Any> Gallery<Place>.save(
    name: String,
    type: String,
    bytes: ByteArray,
): Boolean {
    var place: Place? = null
    val isThere =
        try {
            place = begin(name, type) ?: return false
            write(place, bytes)
            show(place)
        } catch (_: Exception) {
            // No room, a kind of file that Android doesn't take, or too many of the same name.
            false
        }
    if (!isThere) place?.let(::remove)
    return isThere
}

/** The pictures that Android shows in its own app and to all others. */
internal class PhoneGallery(
    private val resolver: ContentResolver,
) : Gallery<Uri> {
    override fun begin(
        name: String,
        type: String,
    ): Uri? {
        val entry =
            ContentValues().apply {
                put(Media.DISPLAY_NAME, name)
                put(Media.MIME_TYPE, type)
                put(Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Zeros")
                put(Media.IS_PENDING, 1)
            }
        return resolver.insert(Media.EXTERNAL_CONTENT_URI, entry)
    }

    override fun write(
        place: Uri,
        bytes: ByteArray,
    ) {
        val file = resolver.openOutputStream(place) ?: throw IOException("No place for the picture")
        file.use { it.write(bytes) }
    }

    override fun show(place: Uri): Boolean =
        resolver.update(place, ContentValues().apply { put(Media.IS_PENDING, 0) }, null, null) > 0

    override fun remove(place: Uri) {
        try {
            resolver.delete(place, null, null)
        } catch (_: RuntimeException) {
            // Android removes what stays pending by itself.
        }
    }
}
