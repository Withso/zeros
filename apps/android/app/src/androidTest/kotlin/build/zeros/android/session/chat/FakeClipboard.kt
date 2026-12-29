package build.zeros.android.session.chat

import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard

/** Keeps what is copied. The one of the phone answers only the window that has the focus. */
internal class FakeClipboard : Clipboard {
    private var entry: ClipEntry? = null
    var isFull = false

    val text: String? get() =
        entry
            ?.clipData
            ?.getItemAt(0)
            ?.text
            ?.toString()
    val html: String? get() = entry?.clipData?.getItemAt(0)?.htmlText

    override suspend fun getClipEntry(): ClipEntry? = entry

    override suspend fun setClipEntry(clipEntry: ClipEntry?) {
        check(!isFull)
        entry = clipEntry
    }
}
