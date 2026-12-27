package build.zeros.composer.intake

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.core.content.IntentCompat

/** What another app shared, and with which chat. Null if the person tapped on the app itself, so has yet to choose. */
public class Shared internal constructor(
    public val received: Received,
    public val chat: String?,
)

/** Null for an intent that shares nothing. Android gives the same one again when it rebuilds the screen. */
public fun shared(intent: Intent): Shared? =
    try {
        read(intent)
    } catch (_: RuntimeException) {
        // Any app can put something into it that nobody else can read.
        null
    }

private fun read(intent: Intent): Shared? {
    val files =
        when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(stream(intent))
            Intent.ACTION_SEND_MULTIPLE -> streams(intent)
            else -> return null
        }.ifEmpty {
            intent.clipData
                ?.let(::received)
                ?.files
                ?.map { it.uri }
                .orEmpty()
        }
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.ifBlank { null }
    val sources = files.filter { it.isFile }.map(::Source)
    if (sources.isEmpty() && text == null) return null
    return Shared(Received(sources, text), intent.getStringExtra(Intent.EXTRA_SHORTCUT_ID))
}

private fun stream(intent: Intent): Uri? = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)

private fun streams(intent: Intent): List<Uri> =
    IntentCompat
        .getParcelableArrayListExtra<Uri?>(
            intent,
            Intent.EXTRA_STREAM,
            Uri::class.java,
        ).orEmpty()
        .filterNotNull()

/**
 * Stands in Android's share window and shows nothing itself. It hands everything on to the screen of the app, which
 * would otherwise open a second time inside the app that shares.
 */
internal class ShareActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        packageManager.getLaunchIntentForPackage(packageName)?.component?.let(::handOn)
        finish()
    }
}

/** What another app shared with this window goes to [screen], together with the right to read it. */
public fun Activity.handOn(screen: ComponentName) {
    val shared = shared(intent) ?: return
    try {
        startActivity(shared.intent(screen))
    } catch (_: SecurityException) {
        // The app that shares may not read its own files, so nobody can.
    }
}

/** The files go along with the right to read them, which ends with the screen that gets it. */
private fun Shared.intent(screen: ComponentName): Intent {
    val uris = received.files.map { it.uri }
    val clip = uris.firstOrNull()?.let { ClipData.newRawUri(null, it) }
    uris.drop(1).forEach { clip?.addItem(ClipData.Item(it)) }
    return Intent(Intent.ACTION_SEND_MULTIPLE)
        .setComponent(screen)
        .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
        .putExtra(Intent.EXTRA_TEXT, received.text)
        .putExtra(Intent.EXTRA_SHORTCUT_ID, chat)
        .apply { clipData = clip }
        .addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_GRANT_READ_URI_PERMISSION,
        )
}
