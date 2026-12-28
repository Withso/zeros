package build.zeros.core.turns

import build.zeros.core.WireJson
import build.zeros.core.asks.isCodexPlan
import build.zeros.core.chat.Message
import build.zeros.core.chat.TurnOpening
import build.zeros.core.chat.messageFiles
import build.zeros.core.composer.Pill
import build.zeros.core.send.PromptSpeed
import build.zeros.core.transcripts.handoff
import build.zeros.core.transcripts.retryHandoff
import build.zeros.core.transcripts.withoutHandoff
import build.zeros.core.trouble.TurnRecord
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal fun entryOf(message: Message): Entry {
    val entry = entryOf(message.id, message.kind, message.payload, message.createdAt)
    if (entry !is Entry.Call) return entry
    val choice =
        when (message.permission?.get("state").string) {
            "allowed" -> Step.Result.How.Allowed
            "denied" -> Step.Result.How.Denied
            else -> return entry
        }
    return entry.copy(permission = choice)
}

internal fun entryOf(opening: TurnOpening): Entry =
    entryOf(opening.id, opening.kind, opening.payload, opening.createdAt)

/** The row and what it holds must agree on the id and the kind, or nobody can say what the row is. */
private fun entryOf(
    id: String,
    kind: String,
    payload: String,
    createdAt: Long,
): Entry {
    val saved = parsed(payload) ?: return Entry.Unknown(id, createdAt, parent = null)
    val isSameRow = saved["id"].string == id && (kind.isEmpty() || saved["kind"].string == kind)
    val entry = if (isSameRow && saved.hasSavedShape()) saved.toEntry(id) else null
    return entry ?: saved.unreadable(id, createdAt, isSameRow)
}

private fun parsed(payload: String): JsonObject? =
    try {
        WireJson.parseToJsonElement(payload).fields
    } catch (_: SerializationException) {
        null
    }

private fun JsonObject.unreadable(
    id: String,
    createdAt: Long,
    isSameRow: Boolean,
): Entry {
    val isByPerson = this["kind"].string == "text" && this["role"].string == "user"
    return if (isSameRow && isByPerson) {
        unreadablePerson(id, createdAt, joins = this["steeredTurnId"].string)
    } else {
        Entry.Unknown(id, createdAt, this["parentToolId"].string)
    }
}

private fun unreadablePerson(
    id: String,
    at: Long,
    joins: String?,
) = Entry.Person(id, at, text = "", emptyList(), summary = null, joins, isReadable = false)

/** Null for a row that another app already gave up on. */
private fun JsonObject.toEntry(id: String): Entry? {
    val at = this["createdAt"].whole ?: return null
    val parent = this["parentToolId"].string
    return when (this["kind"].string) {
        "text" -> {
            toText(id, at, parent)
        }

        "thinking" -> {
            toThought(id, at, parent)
        }

        "tool" -> {
            toCall(id, at, parent)
        }

        "question" -> {
            if (this["toolCallId"].string == null) questionCall(id, at, parent) else Entry.Silent(id, at, parent)
        }

        "mode_switch" -> {
            Entry.Switch(
                id = id,
                at = at,
                axis = this["axis"].string.orEmpty(),
                from = this["from"].string.orEmpty(),
                to = this["to"].string.orEmpty(),
                isByPerson = this["source"].string == "user",
            )
        }

        "subagent" -> {
            Entry.Silent(id, at, parent)
        }

        "error_notice" -> {
            toNotice(id, at, parent)
        }

        else -> {
            this["userTurn"].fields?.let { unreadablePerson(id, at, joins = it["steeredTurnId"].string) }
        }
    }
}

private fun JsonObject.toNotice(
    id: String,
    at: Long,
    parent: String?,
): Entry =
    if (isQuiet()) {
        Entry.Silent(id, at, parent)
    } else {
        Entry.Notice(id, at, parent, this["code"].string, this["message"].string.orEmpty())
    }

private fun JsonObject.toText(
    id: String,
    at: Long,
    parent: String?,
): Entry {
    val role = this["role"].string
    return when {
        role == "user" -> toPerson(id, at)

        role == "thought" -> toThought(id, at, parent)

        // The place where a chat was rebuilt. The person never noticed.
        this["resumeBoundary"].flag == true -> Entry.Silent(id, at, parent)

        else -> toWords(id, at, parent)
    }
}

private fun JsonObject.toWords(
    id: String,
    at: Long,
    parent: String?,
) = Entry.Words(
    id = id,
    at = at,
    parent = parent,
    text = this["text"].string.orEmpty(),
    phase = this["phase"].string,
    messageId = this["messageId"].string,
    isRetracted = this["retracted"].flag == true,
    isQuiet = isQuiet(),
    updatedAt = this["updatedAt"].whole,
    isPlan = isCodexPlan,
)

private fun JsonObject.toThought(
    id: String,
    at: Long,
    parent: String?,
): Entry =
    if (this["retracted"].flag == true) {
        Entry.Silent(id, at, parent)
    } else {
        Entry.Thought(
            id = id,
            at = at,
            parent = parent,
            text = this["text"].string.orEmpty(),
            isHidden = this["redacted"].flag == true,
            duration = this["durationMs"].whole,
            messageId = this["messageId"].string,
            updatedAt = this["updatedAt"].whole,
        )
    }

private fun JsonObject.toPerson(
    id: String,
    at: Long,
): Entry.Person {
    val parts =
        this["segments"]
            .elements
            .orEmpty()
            .mapNotNull { it.fields }
            .ifEmpty { null }
    val attached = parts?.filter { it["type"].string == "attachment" }.orEmpty()
    val action = this["autoAction"].string?.ifEmpty { null }
    val name = this["text"].string.orEmpty()
    val names = mutableListOf<NamedPart>()
    val written =
        parts?.takeIf { it.size > attached.size }?.let { segments ->
            buildString {
                for (part in segments) {
                    val start = length
                    append(part.partWords())
                    if (part["type"].string != "mention" || length == start) continue
                    val path = part["path"].string?.takeIf { it.isNotBlank() } ?: continue
                    val pill =
                        when (part["kind"].string) {
                            "file" -> Pill.File(path)
                            "folder" -> Pill.Folder(path.trimEnd('/'))
                            else -> continue
                        }
                    names += NamedPart(start, length, pill)
                }
            }
        }
    val retry = this["retryText"].string
    val continued = retry?.takeIf { name == "Continue" && it != name }?.removePrefix(TurnRecord.CONTINUATION)
    val context = continued?.retryHandoff(name)
    val shown = if (retry != null) written ?: name else (written ?: name).withoutHandoff()
    val text =
        if (action in ofPullRequest && written != null) {
            listOf(name.withoutHandoff(), shown).filter { it.isNotBlank() }.joinToString("\n\n")
        } else {
            shown
        }.trimEnd()
    return Entry.Person(
        id = id,
        at = at,
        text = text,
        names = if (written == shown && action == null) names.filter { it.end <= text.length } else emptyList(),
        handoff = if (retry != null) context ?: retry.handoff(name) else name.handoff() ?: written?.handoff(),
        editText = continued?.removePrefix(context?.prefix.orEmpty()),
        attachments =
            messageFiles(
                this["attachments"].elements.orEmpty().mapNotNull { it.fields?.toAttachment() },
                attached.map { it.toAttachment() },
                Attachment::attachmentId,
                Attachment::path,
                Attachment::name,
            ),
        summary = this["turnSummary"].fields?.toSummary(),
        joins = this["steeredTurnId"].string,
        isNote = this["localNote"].fields != null,
        action = action,
        from = this["localFrom"].fields?.let { it["title"].string.orEmpty() },
    )
}

/** With these, the text is only what the button says. The parts are what stood in the message field. */
private val ofPullRequest = setOf("create-pr", "create-draft-pr", "resolve", "commit-and-push", "update-branch")

private fun JsonObject.partWords(): String =
    when (this["type"].string) {
        "text" -> this["text"].string
        "mention" -> this["label"].string
        else -> null
    }.orEmpty()

private fun JsonObject.toAttachment() =
    Attachment(
        name = this["name"].string.orEmpty(),
        mimeType = this["mimeType"].string.orEmpty(),
        kind =
            when (this["kind"].string) {
                "image" -> Attachment.Kind.Image
                "text" -> Attachment.Kind.Text
                else -> Attachment.Kind.File
            },
        size = this["size"].whole,
        thumbnail = this["thumbnailUri"].string?.takeIf { it.startsWith("data:") },
        path = this["diskPath"].string,
        attachmentId = this["attachmentId"].string,
    )

private fun JsonObject.toSummary(): Entry.Summary {
    val run = this["run"].fields
    return Entry.Summary(
        startedAt = this["startedAt"].whole,
        endedAt = this["endedAt"].whole,
        status = this["status"].string,
        stopReason = this["stopReason"].string,
        agent = this["agentId"].string,
        model = run?.get("model").string,
        effort = run?.get("effort").string,
        speed = PromptSpeed.recorded(run?.get("speed").string),
        usage = this["usage"].fields?.toUsage(),
        hasChanges = !this["files"].elements.isNullOrEmpty(),
    )
}

private fun JsonObject.toUsage() =
    Entry.Usage(
        accountingVersion = this["accountingVersion"].int,
        costKind = this["costKind"].string,
        input = this["inputTokens"].whole,
        output = this["outputTokens"].whole,
        cacheRead = this["cacheReadTokens"].whole,
        cacheWrite = this["cacheWriteTokens"].whole,
        cost = this["totalCostUsd"].number,
    )

private fun JsonObject.toCall(
    id: String,
    at: Long,
    parent: String?,
) = Entry.Call(
    id = id,
    at = at,
    parent = parent,
    callId = this["toolCallId"].string.orEmpty(),
    nativeId = this["nativeToolCallId"].string,
    title = this["title"].string.orEmpty(),
    kind =
        this["toolKind"].string.let { kind ->
            kindOfCursor[this["title"].string]?.takeIf { kind == "other" } ?: kind
        },
    status =
        when (this["status"].string) {
            "completed" -> Entry.Call.Status.Completed
            "failed" -> Entry.Call.Status.Failed
            else -> Entry.Call.Status.Running
        },
    input = this["rawInput"].fields ?: JsonObject(emptyMap()),
    rawInput = this["rawInput"].takeUnless { it is JsonNull },
    rawOutput = this["rawOutput"].takeUnless { it is JsonNull },
    content = this["content"].elements.orEmpty().mapNotNull { it.fields },
    mergeKey = this["mergeKey"].string,
    isQuiet = isQuiet(),
    updatedAt = this["updatedAt"].whole ?: at,
    settledAt = this["settledAt"].whole,
)

/** Today's agents ask with a call. Before that, a question was a row of its own, with the answers in it. */
private fun JsonObject.questionCall(
    id: String,
    at: Long,
    parent: String?,
): Entry.Call {
    val questions = this["questions"].elements.orEmpty().mapNotNull { it.fields }
    val answers = questions.mapNotNull { it.answerOfQuestion() }
    val input =
        buildJsonObject {
            put("questions", JsonArray(questions.map { buildJsonObject { put("question", it.prompt()) } }))
        }
    val isOpen = answers.isEmpty() && this["blocking"].flag == true
    return Entry.Call(
        id = id,
        at = at,
        parent = parent,
        callId = id,
        nativeId = null,
        title = "",
        kind = "question",
        status = if (isOpen) Entry.Call.Status.Running else Entry.Call.Status.Completed,
        input = input,
        rawInput = input,
        rawOutput = if (answers.isEmpty()) null else answered(answers),
        content = emptyList(),
        mergeKey = null,
        isQuiet = false,
        updatedAt = this["updatedAt"].whole ?: at,
        settledAt = null,
    )
}

private fun JsonObject.answerOfQuestion(): JsonObject? {
    val answer = this["answer"].fields ?: return null
    val options =
        this["options"]
            .elements
            .orEmpty()
            .mapNotNull { it.fields }
            .associate { it["id"].string to it["label"].string }
    val chosen = answer["selectedOptionIds"].elements.orEmpty().mapNotNull { options[it.string] ?: it.string }
    return buildJsonObject {
        put("prompt", prompt())
        put("value", (chosen + listOfNotNull(answer["freeText"].string)).joinToString(", "))
    }
}

private fun JsonObject.prompt(): JsonElement = JsonPrimitive(this["prompt"].string)

private fun answered(answers: List<JsonObject>): JsonObject =
    buildJsonObject {
        put(
            "zerosQuestion",
            buildJsonObject {
                put("outcome", "answered")
                put("answers", buildJsonArray { answers.forEach(::add) })
            },
        )
    }

/** The server has no kind for these two tools of Cursor, and their name is all that it says. */
private val kindOfCursor = mapOf("ls" to "list", "delete" to "delete")
