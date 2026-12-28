package build.zeros.core.above

import build.zeros.core.AgentId
import build.zeros.core.ServerValue
import build.zeros.core.WireJson
import build.zeros.core.chat.Message
import build.zeros.core.known
import build.zeros.core.send.MessageContent
import build.zeros.core.send.PromptAttachment
import build.zeros.core.send.PromptBubble
import build.zeros.core.send.PromptPart
import build.zeros.core.send.PromptSegment
import build.zeros.core.send.PromptSpeed
import build.zeros.core.send.SendOptions
import build.zeros.core.transcripts.handoff
import build.zeros.core.transcripts.retryHandoff
import build.zeros.core.transcripts.withoutHandoff
import build.zeros.core.trouble.Row
import build.zeros.core.trouble.TurnRecord
import build.zeros.core.trouble.part
import build.zeros.core.trouble.text
import build.zeros.core.trouble.value
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement

/** A message of the transcript, put together again to be sent once more. */
internal class SentBefore(
    message: Message,
) {
    private val fields: JsonObject? = Row(message).takeIf { it.isPersons }?.fields

    private val retry = fields?.text("retryText")
    private val shown = fields?.text("text")
    private val original = retry?.removePrefix(TurnRecord.CONTINUATION)
    val handoff =
        when {
            retry == null -> shown?.handoff()
            shown == null || shown == retry -> null
            else -> original?.retryHandoff(shown)
        }
    val text: String? = if (retry == null) shown?.withoutHandoff() else shown
    private val request = if (handoff == null) retry else original?.removePrefix(handoff.prefix)

    private val hasFiles = (fields?.get("attachments") as? JsonArray)?.any() == true

    /** Null when files belong to it that aren't in the workspace, because the transcript doesn't have them. */
    val content: MessageContent?
        get() {
            val text = text ?: return null
            val segments = read<List<PromptSegment>>("segments")
            if (segments == null && (fields?.get("segments") as? JsonArray)?.any {
                    (it as? JsonObject)?.text("type") == "attachment"
                } == true
            ) {
                return null
            }
            val named = read<List<PromptAttachment>>("attachments")
            if (hasFiles && named == null) return null
            val inline =
                segments.orEmpty().filterIsInstance<PromptSegment.Attachment>().map {
                    PromptAttachment(
                        it.name,
                        it.mimeType,
                        it.kind,
                        it.delivery,
                        it.size,
                        it.thumbnailUri,
                        it.diskPath,
                        it.attachmentId,
                    )
                }
            val attachments =
                if (inline.isEmpty()) {
                    named
                } else {
                    named.orEmpty() +
                        inline.filterNot { file ->
                            named.orEmpty().any {
                                (it.diskPath != null && it.diskPath == file.diskPath) ||
                                    (it.attachmentId != null && it.attachmentId == file.attachmentId)
                            }
                        }
                }
            val files = attachments.orEmpty().map { it.reference ?: return null }
            if (hasFiles && files.isEmpty()) return null
            val bubble =
                PromptBubble(
                    retryText = request,
                    displayText = text.takeIf { request != null },
                    attachments = attachments,
                    segments = segments,
                    autoAction = fields?.text("autoAction"),
                )
            val words = listOf(request ?: text).filter { it.isNotBlank() }
            return MessageContent(
                text = text,
                handoff = handoff,
                isContinuation = handoff != null && original != retry,
                parts = (words + files).map(PromptPart::Text),
                bubble = bubble.takeIf { it != PromptBubble() },
            )
        }

    /** What it runs with. It says nothing about what the agent may do, so that stays as it is. */
    val options: SendOptions?
        get() {
            val turn = fields?.part("turnSummary") ?: return null
            val agent = turn.value<AgentId>("agentId")?.known ?: return null
            val run = turn.part("run")
            return SendOptions(
                agent,
                run?.text("model")?.ifBlank {
                    null
                },
                run?.text("effort")?.ifBlank { null },
                speed = PromptSpeed.recorded(run?.text("speed")),
            )
        }

    private inline fun <reified T> read(name: String): T? =
        try {
            fields?.get(name)?.let { WireJson.decodeFromJsonElement<T>(it) }
        } catch (_: SerializationException) {
            null
        }

    private companion object {
        /** `attachmentReferenceBlock` of the protocol. The agent reads it, so it isn't translated. */
        val PromptAttachment.reference: String?
            get() {
                val path = diskPath ?: return null
                val help =
                    if (mimeType.startsWith("image/")) {
                        "Open this image with an image-reading tool before using it."
                    } else {
                        "Read this file with the appropriate tools; inspect the portions needed for the request."
                    }
                return "Attached file: ${JsonPrimitive(name)} ($mimeType)\nPath: ${JsonPrimitive(path)}\n$help"
            }
    }
}

/** What the server calls it, also for one that this version doesn't know. */
@OptIn(ExperimentalSerializationApi::class)
internal val ServerValue<AgentId>.wireName: String
    get() =
        when (this) {
            is ServerValue.Known -> AgentId.serializer().descriptor.getElementName(value.ordinal)
            is ServerValue.Unknown -> raw
        }

/** Keep the failed turn in place and give its retry a short bubble of its own. */
internal fun MessageContent.continued(
    worked: Boolean,
    shown: String,
): MessageContent {
    val first = parts.firstOrNull() as? PromptPart.Text
    val original = bubble?.retryText ?: text
    val prefix = TurnRecord.CONTINUATION
    val words = if (worked && !original.startsWith(prefix)) prefix + original else original
    val prompt =
        when {
            !worked -> parts
            first == null -> listOf(PromptPart.Text(words)) + parts
            first.text.startsWith(prefix) -> parts
            else -> listOf(first.copy(text = prefix + first.text)) + parts.drop(1)
        }
    val next = PromptBubble(retryText = words, displayText = shown, attachments = bubble?.attachments)
    return copy(text = shown, parts = prompt, bubble = next)
}
