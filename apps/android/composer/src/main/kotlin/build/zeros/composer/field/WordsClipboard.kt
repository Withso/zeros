package build.zeros.composer.field

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import androidx.compose.ui.platform.AndroidClipboard
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.Clipboard
import androidx.compose.ui.platform.nativeClipboardManager
import androidx.compose.ui.platform.toClipEntry
import build.zeros.composer.WrittenWords
import build.zeros.core.composer.CopiedWords
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Words
import build.zeros.core.composer.plain
import build.zeros.core.composer.written

/**
 * The clipboard of the phone, for words with pills. Other apps get the pills written out. Beside that go the words as
 * Zeros knows them, so in another chat of the same repository they are pills again.
 *
 * A text field asks for the [clipboardManager] as soon as a word is held, and fails with any other kind of clipboard.
 */
@SuppressLint("VisibleForTests")
internal class WordsClipboard(
    private val system: Clipboard,
    private val words: WrittenWords,
    /** What the names of the pills belong to, see [CopiedWords]. */
    private val home: String,
) : AndroidClipboard {
    override val clipboardManager: ClipboardManager get() = system.nativeClipboardManager

    override suspend fun setClipEntry(clipEntry: ClipEntry?) {
        system.setClipEntry(clipEntry?.let(::given))
    }

    override suspend fun getClipEntry(): ClipEntry? = system.getClipEntry()?.let(::taken)

    private fun given(entry: ClipEntry): ClipEntry {
        val shown =
            entry.clipData
                .takeIf { it.itemCount > 0 }
                ?.getItemAt(0)
                ?.text ?: return entry
        val text = Pills.marked("$shown")
        val copied = Words(text, words.pills.filterKeys(text::contains))
        if (copied.pills.isEmpty()) return entry
        val more = Intent().putExtra(COPIED, CopiedWords(home, copied).encoded())
        val item = ClipData.Item(copied.plain, more, null)
        return ClipData(ClipDescription(null, arrayOf(ClipDescription.MIMETYPE_TEXT_PLAIN)), item).toClipEntry()
    }

    private fun taken(entry: ClipEntry): ClipEntry {
        val item = entry.clipData.takeIf { it.itemCount > 0 }?.getItemAt(0) ?: return entry
        val text = item.text ?: return entry
        val copied =
            item.intent
                ?.getStringExtra(COPIED)
                ?.let(CopiedWords::decoded)
                // Older copies quoted a path as code.
                ?.takeIf { it.words.plain == text.toString() || it.words.written == text.toString() }
                ?.at(home)
                // Another app can't write a pill.
                ?: Words("$text")
        if (copied.pills.isEmpty() && copied.text == text.toString() &&
            copied.text.none { it in Words.Marks }
        ) {
            return entry
        }
        val marked = EditedWords(Words(pills = words.pills), 0).insert(copied).words
        words.pills = marked.pills
        return ClipData.newPlainText(null, marked.text).toClipEntry()
    }

    private companion object {
        const val COPIED = "build.zeros.copied-words"
    }
}
