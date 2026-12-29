package build.zeros.composer.intake

import android.content.Context
import android.content.Intent
import android.net.Uri
import java.io.Closeable

/**
 * Android lends the files of another app to one screen, and takes them back when that ends. That is at once when a
 * person shares something and goes straight back. So the app itself holds [files] until this is closed.
 */
internal class HeldFiles(
    private val context: Context,
    files: List<Uri>,
) : Closeable {
    private var mine = files.toSet().onEach(::hold)

    private fun hold(file: Uri) {
        synchronized(holders) {
            holders.merge(file, 1, Int::plus)
            quietly { context.grantUriPermission(context.packageName, file, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        }
    }

    override fun close() {
        synchronized(holders) {
            for (file in mine) {
                val others = holders.compute(file) { _, count -> (count ?: 0).dec().takeIf { it > 0 } }
                if (others == null) {
                    quietly { context.revokeUriPermission(file, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
                }
            }
            mine = emptySet()
        }
    }

    /** Some files can't be passed on. They are lent for longer or belong to everybody, or can't be read anyway. */
    private fun quietly(action: () -> Unit) {
        try {
            action()
        } catch (_: RuntimeException) {
            return
        }
    }

    private companion object {
        /** Android counts for the whole app, not for each time that a file is shared. */
        val holders = mutableMapOf<Uri, Int>()
    }
}
