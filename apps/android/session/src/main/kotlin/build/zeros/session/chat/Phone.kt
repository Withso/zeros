package build.zeros.session.chat

import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.compose.runtime.Stable
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.core.content.FileProvider
import androidx.core.net.toUri
import build.zeros.core.PersonalFolder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.util.UUID

/** The name comes from an agent. It must not lead anywhere else, and a file takes no more than 255 bytes of it. */
internal fun fileName(name: String): String {
    val last = File(name).name.ifEmpty { "Zeros" }
    val ending = ".${last.substringAfterLast('.', "")}".takeIf { it.length in 2..LONGEST_ENDING }.orEmpty()
    var stem = last.removeSuffix(ending).take(MOST_BYTES)
    while ((stem + ending).toByteArray().size > MOST_BYTES) {
        // A sign that takes two letters goes as a whole.
        stem = stem.dropLast(if (stem.last().isLowSurrogate()) 2 else 1)
    }
    return stem + ending
}

private const val LONGEST_ENDING = 10
private const val MOST_BYTES = 255

/** What the phone does for a chat: its clipboard, its share sheet, its browser and its pictures. */
@Stable
internal class Phone(
    private val context: Context,
    private val clipboard: Clipboard,
) {
    /** False for more than Android takes, which is about half a million letters. */
    suspend fun copy(text: String): Boolean =
        try {
            clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("", text)))
            true
        } catch (_: RuntimeException) {
            false
        }

    /** Very long text goes as a file. Android takes only so much between two apps. False if that isn't possible. */
    suspend fun share(text: String): Boolean {
        if (text.length > MOST_SHARED) return share("Zeros.md", text.toByteArray())
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
        return start(Intent.createChooser(send, null))
    }

    /** Shows a page of the web in the browser. */
    fun open(address: String) {
        start(Intent(Intent.ACTION_VIEW, address.toUri()).addCategory(Intent.CATEGORY_BROWSABLE))
    }

    /** Offers a file to other apps under its [name]. False if that isn't possible. */
    suspend fun share(
        name: String,
        bytes: ByteArray,
    ): Boolean {
        val address = lend(name, bytes) ?: return false
        val send = Intent(Intent.ACTION_SEND).setType(typeOf(name)).putExtra(Intent.EXTRA_STREAM, address)
        send.clipData = ClipData.newRawUri(null, address)
        return start(Intent.createChooser(send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), null))
    }

    /** Shows a file in another app. False if that isn't possible. */
    suspend fun open(
        name: String,
        bytes: ByteArray,
    ): Boolean {
        val address = lend(name, bytes) ?: return false
        val show = Intent(Intent.ACTION_VIEW).setDataAndType(address, typeOf(name))
        return start(Intent.createChooser(show.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), null))
    }

    /** The address under which other apps can read a file. Null without room for it. */
    private suspend fun lend(
        name: String,
        bytes: ByteArray,
    ): Uri? {
        val file =
            withContext(Dispatchers.IO) {
                try {
                    val shared = context.cacheDir.resolve(PersonalFolder.Shared.path)
                    // An app may read what it got only when the person sends it on.
                    val old = System.currentTimeMillis() - KEPT
                    shared.listFiles()?.filter { it.lastModified() < old }?.forEach { it.deleteRecursively() }
                    val folder = File(shared, UUID.randomUUID().toString()).apply { mkdirs() }
                    File(folder, fileName(name)).apply { writeBytes(bytes) }
                } catch (_: IOException) {
                    null
                }
            }
        return file?.let { FileProvider.getUriForFile(context, context.packageName + ".shared", it) }
    }

    /** Puts a picture to the person's own ones. False if that isn't possible. */
    suspend fun save(
        name: String,
        bytes: ByteArray,
    ): Boolean =
        withContext(Dispatchers.IO) {
            val resolver = context.contentResolver
            val entry =
                ContentValues().apply {
                    put(MediaStore.Images.Media.DISPLAY_NAME, name)
                    put(MediaStore.Images.Media.MIME_TYPE, typeOf(name))
                    put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Zeros")
                    put(MediaStore.Images.Media.IS_PENDING, 1)
                }
            var place: Uri? = null
            try {
                place = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, entry) ?: return@withContext false
                resolver.openOutputStream(place)?.use { it.write(bytes) }
                    ?: throw IOException("No place for the picture")
                resolver.update(place, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null)
                true
            } catch (_: Exception) {
                // No room, a kind of file that Android doesn't take, or too many of the same name.
                place?.let(::remove)
                false
            }
        }

    private fun remove(place: Uri) {
        try {
            context.contentResolver.delete(place, null, null)
        } catch (_: RuntimeException) {
            // Android removes what stays pending by itself.
        }
    }

    /** False if no app on this phone takes it. */
    private fun start(intent: Intent): Boolean =
        try {
            context.startActivity(intent)
            true
        } catch (_: RuntimeException) {
            false
        }

    private fun typeOf(name: String): String =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
            ?: "application/octet-stream"

    private companion object {
        const val KEPT = 24 * 60 * 60 * 1000L

        /** In letters. An intent holds one megabyte, and Android puts the text into it twice. */
        const val MOST_SHARED = 100_000
    }
}
