package build.zeros.composer.intake

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import build.zeros.core.composer.TileContent
import java.io.File

/** Shows a file in another app, which may only read it. False when there is none for it, or its copy is gone. */
internal fun Context.opens(content: TileContent.File): Boolean {
    val file = File(content.place)
    if (!file.exists()) return false
    val uri = lent(file) ?: return false
    val intent =
        Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, content.mimeType)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    return try {
        startActivity(intent)
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}
