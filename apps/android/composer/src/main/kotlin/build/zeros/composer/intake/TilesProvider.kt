package build.zeros.composer.intake

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException

/**
 * Lends the copy of one file to the app that shows it, and to no other one. The copies lie where everything of an
 * account is, outside every backup, and a FileProvider has no name for that place.
 */
internal class TilesProvider : ContentProvider() {
    private val folder: File get() = checkNotNull(context).tiles

    override fun onCreate(): Boolean = true

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor {
        val file = file(uri)
        val known = mapOf(OpenableColumns.DISPLAY_NAME to file.name, OpenableColumns.SIZE to file.length())
        val columns = projection?.filter { it in known } ?: known.keys.toList()
        return MatrixCursor(columns.toTypedArray(), 1).apply { addRow(columns.map { known[it] }) }
    }

    override fun getType(uri: Uri): String =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(file(uri).extension.lowercase())
            ?: "application/octet-stream"

    override fun openFile(
        uri: Uri,
        mode: String,
    ): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("Only to read")
        return ParcelFileDescriptor.open(file(uri), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    private fun file(uri: Uri): File {
        val root = folder.canonicalFile
        val file = root.resolve(uri.pathSegments.joinToString("/")).canonicalFile
        if (!file.startsWith(root) || !file.isFile) throw FileNotFoundException()
        return file
    }

    override fun insert(
        uri: Uri,
        values: ContentValues?,
    ): Uri? = null

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int = 0

    override fun delete(
        uri: Uri,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int = 0
}

/** The address of a file for other apps. Null for one that isn't lent. */
internal fun Context.lent(file: File): Uri? {
    val root = tiles.canonicalFile
    val place = file.canonicalFile
    if (!place.startsWith(root)) return null
    return Uri
        .Builder()
        .scheme("content")
        .authority("$packageName.tiles")
        .apply {
            place
                .relativeTo(root)
                .invariantSeparatorsPath
                .split('/')
                .forEach(::appendPath)
        }.build()
}

private val Context.tiles: File get() = noBackupFilesDir.resolve("accounts")
