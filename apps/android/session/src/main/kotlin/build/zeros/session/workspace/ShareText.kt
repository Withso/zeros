package build.zeros.session.workspace

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.os.TransactionTooLargeException
import build.zeros.core.rooms.SessionNotice
import build.zeros.core.transcripts.TranscriptText

/** Puts a whole session on the clipboard, as [copyText] does. */
public fun copyText(
    context: Context,
    text: TranscriptText,
): SessionNotice.Passing? = if (text.fitsClipboard) copyText(context, text.text) else SessionNotice.TooLong

/**
 * Puts [text] on the clipboard. The answer is what the session has to say about it: nothing from Android 13 on, where the
 * phone shows the copy itself.
 */
public fun copyText(
    context: Context,
    text: String,
): SessionNotice.Passing? {
    val clip = ClipData.newPlainText(null, text)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        // The phone then shows the words in its own message, so everyone sees that the right thing was copied.
        clip.description.extras =
            PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false) }
    }
    val isTaken = handsOver { context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip) }
    return when {
        !isTaken -> SessionNotice.TooLong
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU -> SessionNotice.Copied
        else -> null
    }
}

/** Opens Android's sheet to send a whole session somewhere, as [shareText] does. */
public fun shareText(
    context: Context,
    text: TranscriptText,
    title: String,
): SessionNotice.Passing? = if (text.fitsClipboard) shareText(context, text.text, title) else SessionNotice.TooLong

/** Opens Android's sheet to send [text] somewhere, from the activity [context]. Null unless the text is too long. */
public fun shareText(
    context: Context,
    text: String,
    /** Heads the sheet, and an e-mail. */
    title: String,
): SessionNotice.Passing? {
    if (text.length > LONGEST_SHARE) return SessionNotice.TooLong
    val send =
        Intent(Intent.ACTION_SEND)
            .setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, text)
            .putExtra(Intent.EXTRA_SUBJECT, title)
            .putExtra(Intent.EXTRA_TITLE, title)
    return if (handsOver { context.startActivity(Intent.createChooser(send, null)) }) null else SessionNotice.TooLong
}

/** False where the text is too much for the phone after all: how much fits also depends on what else it hands over. */
private fun handsOver(action: () -> Unit): Boolean =
    try {
        action()
        true
    } catch (failure: RuntimeException) {
        if (failure.cause !is TransactionTooLargeException) throw failure
        false
    }

/**
 * One app hands at most 1 MB to another. A shared text travels twice, once with 2 bytes for each letter, so it has to be
 * shorter than one for the clipboard.
 */
private const val LONGEST_SHARE = 180_000
