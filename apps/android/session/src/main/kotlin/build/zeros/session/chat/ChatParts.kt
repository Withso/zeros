package build.zeros.session.chat

import build.zeros.core.markdown.Block
import build.zeros.core.markdown.blocksOf
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChatPage

/** False if the chat doesn't hold it any more. */
internal fun ChatPage.has(opened: Opened): Boolean =
    when (opened.kind) {
        Opened.Kind.Steps -> group(opened.id) != null
        Opened.Kind.Details -> details(opened.id) != null
        Opened.Kind.Helper -> helper(opened.id) != null
        Opened.Kind.Task -> task(opened.id) != null
        Opened.Kind.Plan -> plan(opened.id) != null
        Opened.Kind.Change -> step(opened.id)?.boxes?.getOrNull(opened.number) is Box.Change
        Opened.Kind.Wide -> wide(opened.id).size > opened.number
        Opened.Kind.Photos -> pictures(opened.id).size > opened.number
        Opened.Kind.Messages, Opened.Kind.Photo, Opened.Kind.DraftFile, Opened.Kind.File, Opened.Kind.Ask -> true
    }

/** The tables, the code and the charts in a message or in the words of a step. */
internal fun ChatPage.wide(owner: String): List<Block> =
    words(owner).withInner().filter { it is Block.Table || it is Block.Code || it is Block.Chart }.toList()

/** The pictures of a message or of a step. */
internal fun ChatPage.pictures(owner: String): List<Block.Picture> {
    asked(owner)?.let { return it.pictures() }
    val read =
        step(owner)
            ?.boxes
            .orEmpty()
            .filterIsInstance<Box.Picture>()
            .map { it.picture.asSeen() }
    return read + words(owner).withInner().filterIsInstance<Block.Picture>()
}

private fun ChatPage.words(owner: String): List<Block> =
    said(owner)?.blocks ?: plan(owner)?.let { blocksOf(it.text) } ?: step(owner)
        ?.boxes
        .orEmpty()
        .filterIsInstance<Box.Words>()
        .flatMap { it.blocks }

internal fun Asked.pictures(): List<Block.Picture> =
    attachments.filter { it.kind == Attachment.Kind.Image }.map { it.asPicture() }

/** A picture that a person sent: the whole one, which only the workspace has. */
internal fun Attachment.asPicture(): Block.Picture = Block.Picture(path ?: thumbnail.orEmpty(), name)

/** A picture that a step looked at. What the tool gave is in the chat. */
internal fun Attachment.asSeen(): Block.Picture = Block.Picture(thumbnail ?: path.orEmpty(), name)

/** The small one of a sent picture, for as long as the file at [path] can't be read. */
internal fun ChatPage.thumbnail(path: String): String? =
    items
        .asSequence()
        .filterIsInstance<Asked>()
        .flatMap { it.attachments }
        .firstOrNull { it.path == path && it.thumbnail != null }
        ?.thumbnail

/** With the blocks inside of lists and quotes, in the order in which they are read. */
private fun List<Block>.withInner(): Sequence<Block> =
    asSequence().flatMap { block ->
        when (block) {
            is Block.Quote -> block.blocks.withInner()
            is Block.Items -> block.items.asSequence().flatMap { it.blocks.withInner() }
            else -> sequenceOf(block)
        }
    }
