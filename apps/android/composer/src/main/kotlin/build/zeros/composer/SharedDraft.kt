package build.zeros.composer

import build.zeros.composer.intake.Received
import build.zeros.composer.share.followedBy
import build.zeros.core.composer.AttachmentPolicy
import build.zeros.core.composer.Draft
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.add
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext

/** Copy first, then append to the field as it stands when the last file arrives. */
public suspend fun Composers.copyShare(
    received: Received,
    field: LocalField,
    adopt: (Draft, Set<String>) -> Boolean,
) {
    val target =
        object : TileDraft {
            override var now = Draft()

            override fun change(change: (Draft) -> Draft) {
                now = change(now)
            }
        }
    val room = AttachmentPolicy.MAX_COUNT - field.current.tiles.size
    val text = received.text
    val paste = if (text != null && AttachmentPolicy.isTooLongToPaste(text)) 1 else 0
    val files = received.files.take((room - paste).coerceAtLeast(0))
    var kept = emptySet<String>()
    try {
        // Short text and a paste that doesn't fit both belong in the words.
        val offered = Received(files, text?.takeIf { paste == 1 && room > 0 })
        coroutineScope { Attaching(target, intake, this).take(offered) {} }
        field.flush()
        val current = field.current
        val added = current.add(target.now.tiles)
        val accepted = target.now.tiles.dropLast(added.leftOut)
        val words = text?.takeUnless { accepted.any { tile -> tile.content is TileContent.PastedText } }
        val next = if (words == null) added.draft else added.draft.copy(words = current.words.followedBy(words))
        val ids = accepted.mapTo(mutableSetOf()) { it.id }
        if (!adopt(next, ids)) return
        kept = ids
        field.attachments.reportLeftOut(received.files.size - accepted.count { it.content is TileContent.File })
    } finally {
        // Another picker can take the remaining places while these files are copying.
        val unused = target.now.tiles.filter { it.id !in kept && it.content is TileContent.File }
        if (unused.isNotEmpty()) withContext(NonCancellable) { unused.forEach { intake.forget(it.id) } }
    }
}
