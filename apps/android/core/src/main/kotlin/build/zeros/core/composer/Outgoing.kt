package build.zeros.core.composer

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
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
 * gives the words of another chat, see [conciseTranscript].
 */
public suspend fun Draft.outgoing(
    now: LocalDateTime,
    /** Where the repository lies, in a workspace with several: there the agent starts one folder above it. */
    checkoutPath: String? = null,
    transcript: suspend (TileContent.Chat) -> String,
): Outgoing {
    val files =
        tiles.filterNot { it.state.isFaulty }.map { tile ->
            val path = (tile.state as? TileState.Ready)?.path
            when (val content = tile.content) {
                is TileContent.File -> {
                    val place = checkNotNull(path) { "Not in the workspace yet" }
                    uploaded(content.name, content.mimeType, content.size, place, checkoutPath)
                }

                is TileContent.PastedText -> {
                    val size = content.text.toByteArray().size
                    path?.let { uploaded(PASTED_TEXT, PLAIN_TEXT, size.toLong(), it, checkoutPath) }
                        ?: carried(PASTED_TEXT, content.text)
                }

                is TileContent.Quote -> {
                    carried(content.fileName(now), content.text)
                }

                is TileContent.Comment -> {
                    carried(content.fileName, content.document)
                }

                is TileContent.Chat -> {
                    carried(content.fileName, transcript(content))
                }
            }
        }
    val sent = words.trimmed()
    val text = sent.written
    val segments = sent.segments()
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
    return PromptPart.Text(fileReference(name, mimeType, place)) to
        PromptAttachment(name, mimeType, kind, "reference", size, path, id)
}

/** The words with which every agent is told of a file, as the Mac and the workspace write them. */
private fun fileReference(
    name: String,
    mimeType: String,
    path: String,
): String {
    val instruction =
        if (mimeType.startsWith("image/")) {
            "Open this image with an image-reading tool before using it."
        } else {
            "Read this file with the appropriate tools; inspect the portions needed for the request."
        }
    return "Attached file: ${JsonPrimitive(name)} ($mimeType)\nPath: ${JsonPrimitive(path)}\n$instruction"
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
private const val PASTED_TEXT = "Pasted text.txt"
private const val MOST_SEGMENTS = 512
