package build.zeros.core.send

import build.zeros.core.AgentId
import build.zeros.core.CloudFailure
import build.zeros.core.WireJson
import build.zeros.core.asks.FollowUp
import build.zeros.core.chat.Chat
import build.zeros.core.chat.ChatAddress
import build.zeros.core.composer.AgentChoice
import build.zeros.core.composer.ChatTurn
import build.zeros.core.composer.CommentSource
import build.zeros.core.composer.Draft
import build.zeros.core.composer.EditedWords
import build.zeros.core.composer.Outgoing
import build.zeros.core.composer.Tile
import build.zeros.core.composer.TileContent
import build.zeros.core.composer.TileState
import build.zeros.core.composer.Words
import build.zeros.core.composer.carried
import build.zeros.core.composer.conciseTranscript
import build.zeros.core.composer.matches
import build.zeros.core.composer.outgoing
import build.zeros.core.composer.written
import build.zeros.core.pulls.AgentJob
import build.zeros.core.transcripts.handoff
import build.zeros.core.transcripts.withoutHandoff
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Attachment
import build.zeros.core.turns.ChatReader
import build.zeros.core.turns.LiveState
import build.zeros.core.turns.Said
import build.zeros.core.turns.editable
import java.time.Clock
import java.time.LocalDateTime
import build.zeros.core.composer.PromptAttachment as FieldAttachment
import build.zeros.core.composer.PromptPart as FieldPart
import build.zeros.core.composer.PromptSegment as FieldSegment
import build.zeros.core.composer.segment as fieldSegment

/**
 * What the message field holds, as a message that can wait. [asDraft] brings it back into the field. The words of
 * another chat are read only when it goes, by [AttachedChats].
 */
public suspend fun Draft.message(
    /** Where the repository lies, in a workspace with several. */
    checkoutPath: String?,
    now: LocalDateTime = LocalDateTime.now(),
): MessageContent {
    val local = tiles.filter { it.state !is TileState.Ready && !it.state.isFaulty }
    val preview =
        if (local.isEmpty()) {
            outgoing(now, checkoutPath) { _, _ -> "" }.content
        } else {
            val files =
                tiles.mapNotNull { tile ->
                    when (val file = tile.content) {
                        is TileContent.File -> {
                            PromptAttachment(
                                file.name,
                                file.mimeType,
                                if (file.mimeType.startsWith("image/")) AttachmentKind.Image else AttachmentKind.File,
                            )
                        }

                        is TileContent.PastedText -> {
                            PromptAttachment(file.name, "text/plain", AttachmentKind.Text)
                        }

                        else -> {
                            null
                        }
                    }
                }
            MessageContent(words.written, bubble = PromptBubble(attachments = files))
        }
    return preview.copy(
        draft = WireJson.encodeToString(copy(handoff = null)),
        handoff = handoff,
        waitsForFiles = local.isNotEmpty() || tiles.any { it.content is TileContent.Chat },
        expectedRevision = expectedRevision,
    )
}

/**
 * The same as the words of an answer, which can hold nothing else: the agent opens the files that they name. Null for a
 * message with more than that.
 */
public val MessageContent.answer: String?
    get() {
        val words = parts.map { (it as? PromptPart.Text ?: return null).text }
        return words.filter { it.isNotBlank() }.joinToString("\n\n").takeUnless { waitsForFiles || it.isEmpty() }
    }

/** What a button writes for the person. The chat shows only its short name. */
public val AgentJob.message: MessageContent
    get() =
        MessageContent(
            text = text,
            bubble = shown?.let { PromptBubble(retryText = text, displayText = it, autoAction = action) },
        )

/** For the field, when the message is changed. */
public val MessageContent.asDraft: Draft
    get() =
        try {
            draft?.let { WireJson.decodeFromString<Draft>(it).copy(handoff = handoff) }
        } catch (_: IllegalArgumentException) {
            // Another part of the app keeps something else there.
            null
        } ?: bubble?.displayText?.let { Draft(Words(it), handoff = handoff) }
            ?: Draft(Words(text.withoutHandoff()), handoff = handoff ?: text.handoff())

/** A message that comes back into the field, with [rest], which was written since, behind it. */
public fun Draft.followedBy(rest: Draft): Draft {
    val gap = if (words.isBlank || rest.words.isBlank) "" else "\n"
    val start = words.copy(text = words.text + gap)
    return Draft(
        words = EditedWords(start, start.text.length).insert(rest.words).words,
        tiles =
            (
                tiles.filterNot { tile ->
                    val old = tile.content as? TileContent.Comment
                    old != null && rest.tiles.any { old.matches(it.content) }
                } + rest.tiles
            ).distinctBy { it.id },
        choice = choice ?: rest.choice,
        handoff = handoff ?: rest.handoff,
        revision = revision ?: rest.revision,
    )
}

/** How it stands in the session until the session itself has it. */
public val OutgoingMessage.asked: Asked
    get() =
        Asked(
            id = id,
            text = content.bubble?.displayText ?: content.text,
            at = at,
            attachments =
                content.bubble?.attachments.orEmpty().map {
                    Attachment(
                        name = it.name,
                        mimeType = it.mimeType,
                        kind =
                            when (it.kind) {
                                AttachmentKind.Image -> Attachment.Kind.Image
                                AttachmentKind.Text -> Attachment.Kind.Text
                                AttachmentKind.File -> Attachment.Kind.File
                            },
                        size = it.size,
                        path = it.diskPath,
                        attachmentId = it.attachmentId,
                    )
                },
            isOnItsWay = !hasArrived,
            canChange = !joinsTurn,
            handoff = content.handoff,
        )

/** A message of the session, for the field. Its files are in the workspace already. */
public val Asked.asDraft: Draft
    get() =
        Draft(
            words = editText?.let { Words(it) } ?: editable,
            handoff = handoff,
            tiles =
                attachments.mapIndexedNotNull { index, file ->
                    file.chat?.let { return@mapIndexedNotNull Tile("$id-$index", it, TileState.Ready()) }
                    val path = file.path ?: return@mapIndexedNotNull null
                    val place = path.substring(maxOf(0, path.indexOf(ATTACHED)))
                    val content = TileContent.File(file.name, file.mimeType, file.size ?: 0, place = "")
                    Tile("$id-$index", content, TileState.Ready(place, path.takeIf { it != place }))
                },
        )

/** Where the files of messages lie, from the top of a repository. */
private const val ATTACHED = ".context/"

/** What a plan is implemented with in a session of its own. */
public val FollowUp.NewChat.message: Draft
    get() {
        val tile = Tile(askId, TileContent.PastedText(plan, fileName), TileState.Ready())
        return Draft(Words(text), listOf(tile))
    }

/** Null for an agent that this app doesn't know. */
public val AgentChoice.options: SendOptions?
    get() {
        val agent = AgentId.entries.find { it.wireName == agent } ?: return null
        val mode = PermissionMode.entries.find { it.wireName == permissionMode }
        return SendOptions(agent, model.ifBlank { null }, effort, mode, speed)
    }

public val SendOptions.choice: AgentChoice get() =
    AgentChoice(agent.wireName, model.orEmpty(), effort, permissionMode?.wireName ?: AgentChoice.FULL, speed)

private val PermissionMode.wireName get() = PermissionMode.serializer().descriptor.getElementName(ordinal)

/** Puts the words of other chats into a message that goes. */
internal class AttachedChats(
    private val open: (workspaceId: String, chatId: String) -> Chat,
    private val checkoutPath: (workspaceId: String) -> String?,
    private val clock: Clock,
    private val upload: suspend (ChatAddress, Draft) -> Draft? = { _, _ -> null },
) : MessageFiles {
    override suspend fun prepare(
        chat: ChatAddress,
        content: MessageContent,
    ): MessageContent {
        val draft = content.asDraft
        val ready = if (draft.tiles.all { it.state is TileState.Ready }) draft else upload(chat, draft)
        if (ready == null) throw CloudFailure(CloudFailure.Reason.Unreachable)
        if (ready.tiles.any { it.state !is TileState.Ready }) throw CloudFailure(CloudFailure.Reason.Refused)
        return ready
            .outgoing(LocalDateTime.now(clock), checkoutPath(chat.workspace.workspaceId), ::transcript)
            .content
            .copy(
                draft = WireJson.encodeToString(ready.copy(handoff = null)),
                handoff = content.handoff,
                expectedRevision = content.expectedRevision,
            )
    }

    private suspend fun transcript(
        content: TileContent.Chat,
        room: Int,
    ): String {
        val chat = open(content.workspaceId, content.chatId)
        chat.refresh()
        while (true) {
            val state = chat.state.value
            state.failure?.let { throw it }
            val transcript = state.transcript ?: throw CloudFailure(CloudFailure.Reason.Unreadable)
            if (transcript.isComplete) {
                val items = ChatReader().read(transcript, LiveState(isWorking = false)).items
                val turns = mutableListOf<ChatTurn>()
                for (item in items) {
                    if (item is Asked) {
                        turns +=
                            ChatTurn(item.text, item.attachments.map { "${it.name} (${it.mimeType})" })
                    }
                    if (item !is Said || !item.isAnswer) continue
                    val turn = turns.removeLastOrNull() ?: ChatTurn(null)
                    turns += turn.copy(answers = turn.answers + item.text)
                }
                return conciseTranscript(content.title, turns, clock.instant(), room)
            }
            val before = transcript.messages.size
            chat.loadOlder()
            // Each page is one step further, or nothing is.
            if (chat.state.value.transcript
                    ?.messages
                    ?.size == before && chat.state.value.failure == null
            ) {
                throw CloudFailure(CloudFailure.Reason.Unreadable)
            }
        }
    }
}

/** Only a complete request tells us how much room the replies have. Keep the original draft for editing. */
internal fun PromptBody.encodedWithComments(
    content: MessageContent,
    limit: Int,
): String {
    val full = WireJson.encodeToString(this)
    val shown = bubble ?: return full
    val files = shown.attachments ?: return full
    if (content.draft == null || prompt.none { it is PromptPart.Resource }) return full
    var excess = full.encodeToByteArray().size - limit
    if (excess <= 0) return full

    // The field puts one part per tile after the words, and the same files first in the segments.
    val tiles = content.asDraft.tiles.filterNot { it.state.isFaulty }
    if (tiles.size != files.size || prompt.size < files.size) return full
    val parts = prompt.toMutableList()
    val attachments = files.toMutableList()
    val segments = shown.segments?.toMutableList()
    val sizeFields = if (segments == null) 1 else 2
    for (index in tiles.indices.sortedByDescending { files[it].size }) {
        val comment = tiles[index].content as? TileContent.Comment ?: continue
        val source = comment.source ?: continue
        if (source.bodyStart == null || source.replyStarts.isEmpty()) continue
        val size = files[index].size?.toInt() ?: continue
        val part = parts.size - files.size + index
        val reduced = source.omitEarlierReplies(size, sizeFields, excess)
        val (file, attachment) = carried(files[index].name, reduced)
        val saved = encodedSize(size, sizeFields) - encodedSize(attachment.size.toInt(), sizeFields)
        if (saved <= 0) continue
        parts[part] = file.part
        attachments[index] = attachment.attachment
        segments?.set(index, attachment.fieldSegment.segment)
        excess -= saved
        if (excess <= 0) {
            val updated = shown.copy(attachments = attachments, segments = segments)
            return WireJson.encodeToString(copy(prompt = parts, bubble = updated))
        }
    }
    return full
}

// Only the Base64 and the decimal sizes change length. The content UUID always has the same width.
private fun encodedSize(
    bytes: Int,
    sizeFields: Int,
): Int = (bytes + 2) / 3 * 4 + sizeFields * bytes.toString().length

private fun CommentSource.omitEarlierReplies(
    size: Int,
    sizeFields: Int,
    excess: Int,
): String {
    val target = encodedSize(size, sizeFields) - excess
    var remaining = size
    for ((index, from) in replyStarts.withIndex()) {
        val end = replyStarts.getOrNull(index + 1) ?: document.length
        remaining -= document.encodeToByteArray(from, end).size
        val count = index + 1
        val label = if (count == 1) "reply" else "replies"
        val note = "\n$count earlier $label omitted.\n"
        if (encodedSize(remaining + note.length, sizeFields) <= target || end == document.length) {
            return document.substring(0, replyStarts.first()) + note + document.substring(end)
        }
    }
    return document
}

// The message field names the parts of a message itself, with only those fields that it uses.

private val Outgoing.content: MessageContent
    get() =
        MessageContent(
            text = text,
            parts = prompt.map { it.part },
            bubble =
                bubble?.let { bubble ->
                    PromptBubble(
                        retryText = bubble.retryText,
                        displayText = bubble.displayText,
                        attachments = bubble.attachments?.map { it.attachment },
                        segments = bubble.segments?.map { it.segment },
                    )
                },
        )

private val FieldPart.part: PromptPart
    get() =
        when (this) {
            is FieldPart.Text -> PromptPart.Text(text)
            is FieldPart.File -> PromptPart.Resource(TextResource(resource.uri, null, resource.mimeType, resource.blob))
        }

private val FieldAttachment.attachment: PromptAttachment
    get() =
        PromptAttachment(
            name = name,
            mimeType = mimeType,
            kind = kind.kind,
            delivery = delivery,
            size = size,
            diskPath = diskPath,
            attachmentId = attachmentId,
        )

private val FieldAttachment.Kind.kind: AttachmentKind
    get() =
        when (this) {
            FieldAttachment.Kind.Image -> AttachmentKind.Image
            FieldAttachment.Kind.Text -> AttachmentKind.Text
            FieldAttachment.Kind.File -> AttachmentKind.File
        }

private val FieldSegment.segment: PromptSegment
    get() =
        when (this) {
            is FieldSegment.Text -> {
                PromptSegment.Text(text)
            }

            is FieldSegment.Mention -> {
                val isFolder = kind == FieldSegment.Mention.Kind.Folder
                PromptSegment.Mention(label, path, if (isFolder) MentionKind.Folder else MentionKind.File)
            }

            is FieldSegment.Attachment -> {
                PromptSegment.Attachment(
                    name = name,
                    mimeType = mimeType,
                    kind = kind.kind,
                    delivery = delivery,
                    size = size,
                    diskPath = diskPath,
                    attachmentId = attachmentId,
                )
            }
        }
