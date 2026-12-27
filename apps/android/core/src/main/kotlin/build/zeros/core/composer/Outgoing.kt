package build.zeros.core.composer

import build.zeros.core.WireJson
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.LocalDateTime
import java.util.Base64
import java.util.UUID

/** What a message carries, in the shapes of `POST …/prompts`: [prompt] is for the agent and [bubble] for the chat. */
public data class Outgoing(
    /** The words with every pill written out. */
    val text: String,
    val prompt: List<PromptPart>,
    /** Null for plain words, which the chat shows as they are. */
    val bubble: PromptBubble?,
)

@Serializable
public sealed interface PromptPart {
    @Serializable
    @SerialName("text")
    public data class Text(
        val text: String,
    ) : PromptPart

    /** A small file that travels inside the message. The workspace saves it and tells the agent where it is. */
    @Serializable
    @SerialName("resource")
    public data class File(
        val resource: Content,
    ) : PromptPart {
        @Serializable
        public data class Content(
            val uri: String,
            /** In Base64. */
            val blob: String,
            val mimeType: String,
        )
    }
}

@Serializable
public data class PromptBubble(
    val retryText: String,
    val displayText: String,
    val attachments: List<PromptAttachment>?,
    /** The tiles, and then the words with their pills. */
    val segments: List<PromptSegment>?,
)

@Serializable
public data class PromptAttachment(
    val name: String,
    val mimeType: String,
    val kind: Kind,
    /** Always "reference": the chat never holds the bytes. */
    val delivery: String,
    val size: Long,
    /** In the workspace, from the top of the repository. */
    val diskPath: String,
    val attachmentId: String,
) {
    @Serializable
    public enum class Kind {
        @SerialName("image")
        Image,

        @SerialName("text")
        Text,

        @SerialName("file")
        File,
    }
}

@Serializable
public sealed interface PromptSegment {
    @Serializable
    @SerialName("text")
    public data class Text(
        val text: String,
    ) : PromptSegment

    @Serializable
    @SerialName("mention")
    public data class Mention(
        val label: String,
        val path: String,
        val kind: Kind,
    ) : PromptSegment {
        @Serializable
        public enum class Kind {
            @SerialName("file")
            File,

            @SerialName("folder")
            Folder,
        }
    }

    /** The same fields as [PromptAttachment]. */
    @Serializable
    @SerialName("attachment")
    public data class Attachment(
        val name: String,
        val mimeType: String,
        val kind: PromptAttachment.Kind,
        val delivery: String,
        val size: Long,
        val diskPath: String,
        val attachmentId: String,
    ) : PromptSegment
}

/**
 * What the draft sends. Faulty tiles stay behind, and every other file has to be in the workspace by now. [transcript]
 * gives the words of another chat in as many bytes as are left for them, see [conciseTranscript].
 */
public suspend fun Draft.outgoing(
    now: LocalDateTime,
    /** Where the repository lies, in a workspace with several: there the agent starts one folder above it. */
    checkoutPath: String? = null,
    transcript: suspend (chat: TileContent.Chat, room: Int) -> String,
): Outgoing {
    val room = roomForChats
    val sending = tiles.filterNot { it.state.isFaulty }
    val files =
        sending.map { tile ->
            val path = (tile.state as? TileState.Ready)?.path
            when (val content = tile.content) {
                is TileContent.File -> {
                    val place = checkNotNull(path) { "Not in the workspace yet" }
                    uploaded(content.name, content.mimeType, content.size, place, checkoutPath)
                }

                is TileContent.PastedText -> {
                    val size = content.text.toByteArray().size
                    path?.let { uploaded(content.name, PLAIN_TEXT, size.toLong(), it, checkoutPath) }
                        ?: carried(content.name, content.text)
                }

                is TileContent.Quote -> {
                    carried(content.fileName(now), content.text)
                }

                is TileContent.Comment -> {
                    carried(content.fileName, content.document)
                }

                is TileContent.Chat -> {
                    carried(content.fileName, transcript(content, room))
                }
            }
        }
    val sent = words.trimmed()
    val text = sent.written
    val segments = sent.segments()
    val full = outgoing(text, segments, files)
    if (sending.none { (it.content as? TileContent.Comment)?.source?.replyStarts?.isNotEmpty() == true }) return full
    // Measure all the words, references, segments and Base64 together. Leave room for the request envelope.
    val used =
        WireJson.encodeToString(full.prompt).encodeToByteArray().size +
            WireJson.encodeToString(full.bubble).encodeToByteArray().size
    var excess = used + BESIDE - LARGEST_MESSAGE
    if (excess <= 0) return full
    val fitting = files.toMutableList()
    for (index in sending.indices.sortedByDescending { files[it].second.size }) {
        val comment = sending[index].content as? TileContent.Comment ?: continue
        val source = comment.source ?: continue
        if (source.replyStarts.isEmpty()) continue
        val before = files[index].first as PromptPart.File
        val reduced = source.omitEarlierReplies(excess)
        val after = carried(comment.fileName, reduced)
        fitting[index] = after
        excess -= before.resource.blob.length - (after.first as PromptPart.File).resource.blob.length
        if (excess <= 0) break
    }
    return outgoing(text, segments, fitting)
}

private fun CommentSource.omitEarlierReplies(excess: Int): String {
    val start = replyStarts.first()
    var removed = 0
    for ((index, from) in replyStarts.withIndex()) {
        val end = replyStarts.getOrNull(index + 1) ?: document.length
        removed += document.encodeToByteArray(from, end).size
        val count = index + 1
        val label = if (count == 1) "reply" else "replies"
        val note = "\n$count earlier $label omitted.\n"
        // Three bytes saved remove four characters of Base64, rounded to complete groups.
        if ((removed - note.length) / 3 * 4 >= excess || end == document.length) {
            return document.substring(0, start) + note + document.substring(end)
        }
    }
    return document
}

private fun outgoing(
    text: String,
    segments: List<PromptSegment>,
    files: List<Attached>,
): Outgoing {
    val attachments = files.map { it.second }
    val isPlain = files.isEmpty() && segments.none { it is PromptSegment.Mention }
    return Outgoing(
        text = text,
        // The API of Claude refuses an empty text.
        prompt = listOf(PromptPart.Text(text)).filter { it.text.isNotEmpty() } + files.map { it.first },
        bubble =
            if (isPlain) {
                null
            } else {
                PromptBubble(
                    retryText = text,
                    displayText = text,
                    attachments = attachments.ifEmpty { null },
                    segments = (attachments.map { it.segment } + segments).takeIf { it.size <= MOST_SEGMENTS },
                )
            },
    )
}

/** For each chat that goes along. The server reads only so much of one message, and more would be refused as a whole. */
private val Draft.roomForChats: Int
    get() {
        val sent = tiles.filterNot { it.state.isFaulty }
        val carried =
            sent.sumOf {
                when (val content = it.content) {
                    is TileContent.Quote -> content.text.toByteArray().size
                    is TileContent.Comment -> content.document.toByteArray().size
                    is TileContent.PastedText -> if (it.isInWorkspace) 0 else content.text.toByteArray().size
                    is TileContent.File, is TileContent.Chat -> 0
                }
            }
        // The words are in it four times, with a sign before every quote and at every end of a line.
        val rest = LARGEST_MESSAGE - BESIDE - words.written.toByteArray().size * 6 - sent.size * BESIDE_A_FILE
        // Base64 makes four bytes of three.
        val room = (rest / 4 * 3 - carried) / sent.count { it.content is TileContent.Chat }.coerceAtLeast(1)
        return room.coerceAtLeast(0)
    }

private val Tile.isInWorkspace: Boolean get() = (state as? TileState.Ready)?.path != null

private typealias Attached = Pair<PromptPart, PromptAttachment>

private fun uploaded(
    name: String,
    mimeType: String,
    size: Long,
    path: String,
    checkoutPath: String?,
): Attached {
    val place = if (checkoutPath == null) path else "${checkoutPath.trimEnd('/')}/$path"
    val kind =
        when {
            mimeType.startsWith("image/") -> PromptAttachment.Kind.Image
            mimeType == PLAIN_TEXT -> PromptAttachment.Kind.Text
            else -> PromptAttachment.Kind.File
        }
    // The folder of the file is named after its upload.
    val id = path.substringBeforeLast('/', "").substringAfterLast('/')
    return PromptPart.Text(AttachmentPolicy.reference(name, mimeType, place)) to
        PromptAttachment(name, mimeType, kind, "reference", size, path, id)
}

/** Its bytes name it, because the workspace refuses another text under a name it has. */
private fun carried(
    name: String,
    text: String,
): Attached {
    val bytes = text.toByteArray()
    val id = UUID.nameUUIDFromBytes(bytes).toString()
    // Zeros on the Mac opens only names without spaces.
    val filename = name.replace(' ', '_')
    val file =
        PromptPart.File.Content(
            "zeros-attachment://$id/$filename",
            Base64.getEncoder().encodeToString(bytes),
            PLAIN_TEXT,
        )
    val path = ".context/local/attachments/$id/$filename"
    return PromptPart.File(file) to
        PromptAttachment(name, PLAIN_TEXT, PromptAttachment.Kind.Text, "reference", bytes.size.toLong(), path, id)
}

private val PromptAttachment.segment: PromptSegment
    get() = PromptSegment.Attachment(name, mimeType, kind, delivery, size, diskPath, attachmentId)

private fun Words.trimmed(): Words = copy(text = text.trim())

/** Files and folders stay pills in the chat. The chat finds commands, skills and pull requests in the text itself. */
private fun Words.segments(): List<PromptSegment> {
    val segments = mutableListOf<PromptSegment>()
    val plain = StringBuilder()

    fun endText() {
        if (plain.isNotEmpty()) segments += PromptSegment.Text(plain.toString())
        plain.clear()
    }
    for (letter in text) {
        val mention =
            when (val pill = pills[letter]) {
                is Pill.File -> PromptSegment.Mention(pill.label, pill.path, PromptSegment.Mention.Kind.File)
                is Pill.Folder -> PromptSegment.Mention(pill.label, pill.path, PromptSegment.Mention.Kind.Folder)
                null -> null.also { if (letter !in Words.Marks) plain.append(letter) }
                else -> null.also { plain.append(pill.written) }
            }
        if (mention != null) {
            endText()
            segments += mention
        }
    }
    endText()
    return segments
}

private const val PLAIN_TEXT = "text/plain"
private const val MOST_SEGMENTS = 512
private const val LARGEST_MESSAGE = 256 * 1024

/** What a message says besides its words and files, and about each of its files. */
private const val BESIDE = 4_000
private const val BESIDE_A_FILE = 1_500
