package build.zeros.core.send

import build.zeros.core.WireJson
import build.zeros.core.composer.Pill
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.Words
import build.zeros.core.composer.fileName
import build.zeros.core.composer.label
import build.zeros.core.composer.written
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.NamedPart
import kotlinx.serialization.Serializable
import java.util.UUID

/** Only the ranges and chat tiles missing from history. Never match names by searching a person's message. */
@Serializable
public class SentNames internal constructor(
    private val fingerprint: String,
    private val names: List<NamedPart>,
    private val chats: Map<Int, SentChat>,
    private val flat: MarkedWords? = null,
) {
    internal val encoded: String by lazy { WireJson.encodeToString(this) }

    internal val bytes: Int by lazy { encoded.encodeToByteArray().size }

    internal fun inText(text: String): List<NamedPart> {
        val key = text.fingerprint()
        return when (key) {
            fingerprint -> names
            flat?.fingerprint -> flat.names
            else -> emptyList()
        }
    }

    internal fun applyTo(asked: Asked): Asked {
        val marked = inText(asked.text)
        val all = if (marked.isEmpty()) asked.names else (asked.names + marked).sortedBy { it.start }
        var end = 0
        for (part in all) {
            if (part.start < end || part.end <= part.start || part.end > asked.text.length) return asked
            end = part.end
        }
        val files =
            if (chats.isEmpty()) {
                asked.attachments
            } else {
                asked.attachments.mapIndexed { index, file ->
                    val chat = chats[index]
                    if (chat != null && chat.matches(file)) {
                        file.copy(chat = chat.tile)
                    } else {
                        file
                    }
                }
            }
        return asked.copy(names = all, attachments = files)
    }
}

@Serializable
internal class SentChat(
    val id: String,
    val tile: TileContent.Chat,
) {
    fun matches(file: Attachment): Boolean {
        if (file.name != tile.fileName) return false
        return file.attachmentId?.let { it == id } ?: (file.path?.endsWith("/$id/${file.name}") == true)
    }
}

private fun String.fingerprint(): String = UUID.nameUUIDFromBytes(encodeToByteArray()).toString()

internal fun MessageContent.names(inHistory: Boolean): SentNames? {
    if (draft == null) return null
    val original = asDraft
    val words = original.words
    val chats =
        original.tiles
            .filterNot { it.state.isFaulty }
            .mapIndexedNotNull { index, tile ->
                val chat = tile.content as? TileContent.Chat ?: return@mapIndexedNotNull null
                val id = bubble?.attachments?.getOrNull(index)?.attachmentId ?: return@mapIndexedNotNull null
                index to SentChat(id, chat)
            }.toMap()
    if (chats.isEmpty() && words.pills.isEmpty()) return null
    val mentions = inHistory && bubble?.segments?.any { it is PromptSegment.Mention } == true
    val shown = words.marked(mentions)
    if (shown.names.isEmpty() && chats.isEmpty() && !mentions) return null
    return SentNames(shown.fingerprint, shown.names, chats, if (mentions) words.marked(false) else null)
}

@Serializable
internal class MarkedWords(
    val fingerprint: String,
    val names: List<NamedPart>,
)

private fun Words.marked(mentions: Boolean): MarkedWords {
    val names = mutableListOf<NamedPart>()
    val shown =
        buildString {
            for (letter in text.trim()) {
                val pill = pills[letter]
                when {
                    pill == null -> {
                        if (letter !in Words.Marks) append(letter)
                    }

                    mentions && (pill is Pill.File || pill is Pill.Folder) -> {
                        append(pill.label)
                    }

                    else -> {
                        val start = length
                        append(pill.written)
                        names += NamedPart(start, length, pill)
                    }
                }
            }
        }
    return MarkedWords(shown.fingerprint(), names)
}

/** Until history takes over, the message shows the words of the outgoing prompt. */
public val OutgoingMessage.named: Asked
    get() = content.names(inHistory = false)?.applyTo(asked) ?: asked

/** A queue head must fit in a single database row even after years of sending messages. */
internal fun Map<String, SentNames>.keeping(
    id: String,
    names: SentNames?,
): Map<String, SentNames> {
    if (names == null) return this
    val latest = this + (id to names)
    var room = MAX_NAMES_BYTES
    for ((key, entry) in latest.entries.toList().asReversed()) {
        room -= entry.bytes
        if (room < 0) {
            return latest.entries
                .dropWhile { it.key != key }
                .drop(1)
                .associate { it.toPair() }
        }
    }
    return latest
}

private const val MAX_NAMES_BYTES = 256_000
