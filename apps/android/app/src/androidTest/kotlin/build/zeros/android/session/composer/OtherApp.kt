package build.zeros.android.session.composer

import android.content.ContentProvider
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.ProviderInfo
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import androidx.test.platform.app.InstrumentationRegistry
import build.zeros.composer.intake.Source
import org.junit.Assert.assertEquals
import java.io.File
import java.io.FileNotFoundException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Holds the files of [other] as the whole app, no matter which screen got them. */
internal class HoldingApp(
    context: Context,
    private val other: OtherApp,
) : ContextWrapper(context) {
    override fun getApplicationContext(): Context = this

    override fun grantUriPermission(
        toPackage: String,
        uri: Uri,
        modeFlags: Int,
    ) {
        assertEquals(packageName to Intent.FLAG_GRANT_READ_URI_PERMISSION, toPackage to modeFlags)
        if (other.isUnwilling) throw SecurityException("Not yours")
        other.held += uri
    }

    override fun revokeUriPermission(
        uri: Uri,
        modeFlags: Int,
    ) {
        other.held -= uri
    }
}

/** An app that gives its files to others, and may be slow, sparing with words, or unwilling. */
internal class OtherApp(
    private val folder: File,
) : ContentProvider() {
    private class Entry(
        val name: String?,
        val kind: String?,
        val size: Long?,
        val bytes: ByteArray?,
        val sparse: Boolean = false,
    )

    // Grants belong to the whole process. Separate providers must not name different files with the same URI.
    private val root = Uri.parse("content://$OTHER_APP/${UUID.randomUUID()}")
    private val entries = mutableMapOf<String, Entry>()

    /** Two files are opened at the same time. */
    val opened: MutableList<String> = CopyOnWriteArrayList()

    /** Opening waits for it. */
    var gate = CountDownLatch(0)

    /** Whether it stops opening a file that nobody wants any more. Most apps don't. */
    var listens = false

    @Volatile
    var isUnwilling = false

    /** What it gives even when it is unwilling, because this app holds it. */
    val held: MutableSet<Uri> = ConcurrentHashMap.newKeySet()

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
        return Source(Uri.withAppendedPath(root, key))
    }

    fun largeFile(
        name: String,
        kind: String,
        size: Long,
    ): Source {
        val key = "${entries.size}"
        entries[key] = Entry(name, kind, size, null, sparse = true)
        return Source(Uri.withAppendedPath(root, key))
    }

    private fun entry(uri: Uri): Entry {
        if (isUnwilling && uri !in held) throw SecurityException("Not yours")
        return entries.getValue(uri.lastPathSegment.orEmpty())
    }

    override fun onCreate(): Boolean = true

    var beforeQuery: () -> Unit = {}

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? {
        beforeQuery()
        val entry = entry(uri)
        if (entry.name == null && entry.size == null) return null
        return MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE))
            .apply { addRow(arrayOf<Any?>(entry.name, entry.size)) }
    }

    override fun getType(uri: Uri): String? = entry(uri).kind

    override fun openAssetFile(
        uri: Uri,
        mode: String,
        signal: CancellationSignal?,
    ): AssetFileDescriptor? {
        signal?.setOnCancelListener { if (listens) gate.countDown() }
        return super.openAssetFile(uri, mode, signal).also { signal?.throwIfCanceled() }
    }

    override fun openFile(
        uri: Uri,
        mode: String,
    ): ParcelFileDescriptor {
        val entry = entry(uri)
        opened += uri.lastPathSegment.orEmpty()
        check(gate.await(1, TimeUnit.MINUTES)) { "Nobody opened the gate" }
        if (entry.sparse) {
            val file = folder.apply { mkdirs() }.resolve("other-${uri.lastPathSegment}")
            java.io.RandomAccessFile(file, "rw").use { it.setLength(checkNotNull(entry.size)) }
            return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        }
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
