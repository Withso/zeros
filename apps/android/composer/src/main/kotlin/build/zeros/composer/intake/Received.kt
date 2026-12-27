package build.zeros.composer.intake

import android.content.ClipData
import android.content.ContentResolver
import android.net.Uri
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.content.ReceiveContentListener
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.ui.Modifier
import java.io.Closeable
import java.lang.ref.Reference

/** One file that a person gave to the app. */
public data class Source(
    val uri: Uri,
    /** Chosen in the window for files, so it goes as it is. Everything else is for looking at. */
    val isExact: Boolean = false,
    /** Tapped in the [PhotoPanel], which gives it a number as long as it stands in the field. */
    internal val isInPanel: Boolean = false,
    /** A photo the camera just wrote for this app. Nobody else has it, and it goes once it is copied. */
    internal val isOurs: Boolean = false,
)

/** What another app handed over in one go, in its order. */
public class Received internal constructor(
    public val files: List<Source>,
    /** Words and links. */
    public val text: String?,
    private val giveBack: () -> Unit = {},
) : Closeable {
    /** Gives the permission for the files back. They can't be read after it, so first bring them in. */
    override fun close(): Unit = giveBack()

    /** They stay readable until this is closed, also when the screen that got them ends before. */
    internal fun heldBy(intake: Intake): Received {
        val held = intake.hold(files)
        return Received(files, text) {
            held.close()
            giveBack()
        }
    }

    internal fun withText(change: (String) -> String): Received = Received(files, text?.let(change), giveBack)
}

internal fun received(
    clip: ClipData,
    giveBack: () -> Unit = {},
): Received {
    val items = List(clip.itemCount, clip::getItemAt)
    val (files, words) = items.partition { it.uri?.isFile == true }
    return Received(
        files = files.map { Source(it.uri) },
        text = words.mapNotNull { it.words }.joinToString("\n").ifBlank { null },
        giveBack = giveBack,
    )
}

private val ClipData.Item.words: String?
    get() = (text ?: uri?.takeIf { it.scheme != ContentResolver.SCHEME_FILE })?.toString()

/** Only an address that the other app opens for this one. A bare path could name a file of this app. */
internal val Uri.isFile: Boolean get() = scheme == ContentResolver.SCHEME_CONTENT

/**
 * Pictures and files from the clipboard and the keyboard, for a text field with a `TextFieldState`. Text goes into the
 * field as always, unless it [isLong].
 */
@OptIn(ExperimentalFoundationApi::class)
public fun Modifier.receivesPastes(
    isLong: (String) -> Boolean,
    onReceive: (Received) -> Unit,
): Modifier =
    contentReceiver(
        ReceiveContentListener { content ->
            val files = mutableListOf<Source>()
            val texts = mutableListOf<String>()
            val rest =
                content.consume { item ->
                    val file = item.uri?.takeIf(Uri::isFile)
                    val text = item.text?.toString()
                    when {
                        file != null -> files.add(Source(file))
                        text != null && isLong(text) -> texts.add(text)
                        else -> false
                    }
                }
            if (files.size + texts.size > 0) {
                val text = texts.joinToString("\n").ifEmpty { null }
                // The keyboard's permission for its picture ends when nobody holds this any more.
                onReceive(Received(files, text) { Reference.reachabilityFence(content) })
            }
            rest
        },
    )
