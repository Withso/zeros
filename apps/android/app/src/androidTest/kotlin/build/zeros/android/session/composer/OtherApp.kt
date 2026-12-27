package build.zeros.android.session.composer

import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentValues
import android.content.pm.ProviderInfo
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.composer.intake.Source
import java.io.File
import java.io.FileNotFoundException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch

/** An app that gives its files to others, and may be slow, sparing with words, or unwilling. */
internal class OtherApp(
    private val folder: File,
) : ContentProvider() {
    private class Entry(
        val name: String?,
        val kind: String?,
        val size: Long?,
        val bytes: ByteArray?,
    )

    private val entries = mutableMapOf<String, Entry>()

    /** Two files are opened at the same time. */
    val opened: MutableList<String> = CopyOnWriteArrayList()

    /** Opening waits for it. */
    var gate = CountDownLatch(0)
    var isUnwilling = false

    val resolver: ContentResolver = ContentResolver.wrap(this)

    init {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        attachInfo(context, ProviderInfo().apply { authority = OTHER_APP })
    }

    /** Without [bytes] the file is gone by the time somebody reads it. */
    fun offer(
        bytes: ByteArray?,
        name: String?,
        kind: String?,
        size: Long? = bytes?.size?.toLong(),
    ): Source {
        val key = "${entries.size}"
        entries[key] = Entry(name, kind, size, bytes)
        return Source(Uri.parse("content://$OTHER_APP/$key"))
    }

    private fun entry(uri: Uri): Entry {
        if (isUnwilling) throw SecurityException("Not yours")
        return entries.getValue(uri.lastPathSegment.orEmpty())
    }

    override fun onCreate(): Boolean = true

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? {
        val entry = entry(uri)
        if (entry.name == null && entry.size == null) return null
        return MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE))
            .apply { addRow(arrayOf<Any?>(entry.name, entry.size)) }
    }

    override fun getType(uri: Uri): String? = entry(uri).kind

    override fun openFile(
        uri: Uri,
        mode: String,
    ): ParcelFileDescriptor {
        val entry = entry(uri)
        opened += uri.lastPathSegment.orEmpty()
        gate.await()
        val bytes = entry.bytes ?: throw FileNotFoundException()
        val file = folder.apply { mkdirs() }.resolve("other-${uri.lastPathSegment}").apply { writeBytes(bytes) }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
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

private const val OTHER_APP = "other.app"
