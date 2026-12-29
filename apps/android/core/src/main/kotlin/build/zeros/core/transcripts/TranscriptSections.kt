package build.zeros.core.transcripts

import build.zeros.core.transcripts.TranscriptEntry.HelperMark
import build.zeros.core.transcripts.TranscriptEntry.Notice
import build.zeros.core.transcripts.TranscriptEntry.Question
import build.zeros.core.transcripts.TranscriptEntry.Role
import build.zeros.core.transcripts.TranscriptEntry.Text
import build.zeros.core.transcripts.TranscriptEntry.Thinking
import build.zeros.core.transcripts.TranscriptEntry.Tool
import build.zeros.core.transcripts.TranscriptEntry.Unknown
import build.zeros.core.transcripts.TranscriptEntry.Wakeup
import kotlinx.serialization.json.JsonObject

/** Writes each message as a part of a Markdown document, with the headings and marks of the Mac. */
internal class TranscriptSections(
    /** What helper agents did, by the step that started them. */
    private val helpers: Map<String, List<TranscriptEntry>>,
    /** Left out of the names of steps. */
    private val folder: String?,
    /** A time in milliseconds as the person's clock shows it. */
    private val clockTime: (Long) -> String,
) {
    /** Empty for what a transcript leaves out. [depth] is how many helper agents stand between it and the person. */
    fun section(
        entry: TranscriptEntry,
        depth: Int = 0,
    ): String =
        when (entry) {
            is Text -> if (entry.isQuiet) quiet(entry.fallback?.sentence ?: entry.text, depth) else text(entry, depth)
            is Notice -> if (entry.isQuiet) quiet(entry.rawMessage ?: entry.message, depth) else notice(entry, depth)
            is Tool -> if (entry.isQuiet && !entry.isQuietStep) diagnosis(entry, depth) else step(entry, depth)
            is Thinking -> thinking(entry.text, entry.isRedacted, depth)
            is Question -> question(entry, depth)
            is HelperMark, is Unknown -> ""
        }

    private fun text(
        text: Text,
        depth: Int,
    ): String =
        when {
            text.role == Role.User -> prompt(text, depth)
            text.wakeup != null -> large("Status", depth) + TranscriptClipping.prose(sentence(text.wakeup))
            text.role == Role.Thought -> thinking(text.text, text.isRedacted, depth)
            text.role == Role.System -> large("System", depth) + prose(text.text, EMPTY_MESSAGE)
            else -> large("Assistant", depth) + prose(text.text, EMPTY_MESSAGE)
        }

    private fun prompt(
        text: Text,
        depth: Int,
    ): String {
        val isFromZeros = text.isEndOfHandedWork
        val heading =
            when {
                isFromZeros -> "Zeros note"
                text.action.isNullOrEmpty() -> "User"
                else -> "User · sent by Zeros (${text.action})"
            }
        val said =
            text.request
                .takeIf { isFromZeros }
                .orEmpty()
                .ifEmpty { text.text }
        val attachments =
            if (text.attachments.isEmpty()) {
                ""
            } else {
                "\n\nAttachments: ${TranscriptClipping.prose(text.attachments.joinToString(", "))}"
            }
        return large(heading, depth) + prose(said, EMPTY_MESSAGE) + attachments
    }

    /** Zeros told the agent that work it gave to another chat is over. */
    private val Text.isEndOfHandedWork: Boolean
        get() = action == "handover-result" && HANDED_WORK.containsMatchIn(request ?: text)

    private fun sentence(wakeup: Wakeup): String {
        val isLoop = wakeup.source == "loop_wakeup"
        val reason = wakeup.reason.orEmpty().trimmed()
        val due = wakeup.dueAt?.takeIf { it > 0 && it <= LAST_TIME }
        return when {
            wakeup.source == "provider_activity" -> {
                "Agent resumed work"
            }

            reason.isEmpty() -> {
                if (isLoop) "Woke up on schedule" else "Scheduled task started"
            }

            else -> {
                val name = if (due == null) reason else wakeup.reason
                val time = due?.let { " · due ${clockTime(it.toLong())}" }.orEmpty()
                "${if (isLoop) "Woke up for" else "Scheduled task"} “$name”$time"
            }
        }
    }

    private fun thinking(
        text: String,
        isRedacted: Boolean,
        depth: Int,
    ) = small("Thinking", depth) + if (isRedacted) "_(redacted by the model)_" else prose(text, "_(empty)_")

    private fun notice(
        notice: Notice,
        depth: Int,
    ): String {
        val said =
            if (notice.code == "model_safety_buffering") {
                "Verifying response…"
            } else {
                TranscriptSecrets.readable(notice.message).ifEmpty { "The provider reported an error." }
            }
        val raw = TranscriptSecrets.removedFrom(notice.rawMessage ?: notice.message)
        val detail =
            if (raw == said) {
                ""
            } else {
                "\n\nProvider detail:\n" + TranscriptClipping.block(raw, clipped = TranscriptClipping::prose)
            }
        return small(if (notice.isError) "Error" else "Warning", depth) + TranscriptClipping.prose(said) + detail
    }

    private fun quiet(
        message: String,
        depth: Int,
    ) = small(QUIET, depth) + TranscriptClipping.prose(TranscriptSecrets.removedFrom(message))

    /** The chat hides it, but the agent did it. */
    private val Tool.isQuietStep get() = origin.isMarkedQuiet && !nativeCallId.isNullOrEmpty()

    private fun diagnosis(
        tool: Tool,
        depth: Int,
    ): String {
        val all =
            listOf(tool.title, tool.input.asTranscriptText(), tool.output.asTranscriptText())
                .filter { it.isNotEmpty() }
                .joinToString("\n\n")
        return small(QUIET, depth) +
            TranscriptClipping.block(TranscriptSecrets.removedFrom(all), clipped = TranscriptClipping::prose)
    }

    private fun question(
        question: Question,
        depth: Int,
    ) = small("Question", depth) +
        question.asked.joinToString("\n") {
            val answer = TranscriptClipping.prose(it.answer)
            "- ${TranscriptClipping.prose(it.prompt)}" + if (answer.isEmpty()) "" else " → $answer"
        }

    private fun step(
        tool: Tool,
        depth: Int,
    ): String {
        val title = tool.title.ifEmpty { tool.kind.orEmpty() }.ifEmpty { "tool" }
        val areChecksRunning = TranscriptChecks.areRunning(tool)
        val status = if (areChecksRunning) "checks pending" else tool.status.words
        val heading = heading(SMALL, depth) + " Tool · ${withoutFolder(title)}" + status?.let { " — $it" }.orEmpty()
        val input = if (saysTheSame(title, tool)) "" else tool.input.asTranscriptText().trimmed()
        val language = if (tool.input is JsonObject) "json" else ""
        return listOfNotNull(
            heading,
            labelled("Input:", TranscriptClipping.block(input, language)),
            labelled("Output:", TranscriptClipping.block(tool.outputText())),
            TranscriptChecks.RUNNING.takeIf { areChecksRunning },
            answers(tool),
            helper(tool, depth),
        ).joinToString("\n\n")
    }

    private fun labelled(
        label: String,
        block: String,
    ) = if (block.isEmpty()) null else "$label\n$block"

    /** A step that only reads a file has nothing in its input that its name doesn't say. */
    private fun saysTheSame(
        title: String,
        tool: Tool,
    ): Boolean {
        val values = tool.input.fields.values
        return values.isNotEmpty() &&
            values.all { value -> value.asText.let { it != null && it.length >= SHORTEST_VALUE && it in title } }
    }

    private fun withoutFolder(title: String): String {
        val folder = folder?.removeSuffix("/")
        return if (folder.isNullOrEmpty()) title else title.replace("$folder/", "").replace(folder, ".")
    }

    /** What the person answered to a question of the agent stands only here. */
    private fun answers(tool: Tool): String? {
        val record = tool.output.fields[ANSWERS] as? JsonObject ?: return null
        val lines =
            (record["answers"] as? List<*>).orEmpty().map { answer ->
                val fields = (answer as? JsonObject).fields
                "- ${TranscriptClipping.prose(fields.textOf("prompt").orEmpty())} → " +
                    TranscriptClipping.prose(fields.textOf("value").orEmpty())
            }
        return (listOf("Question ${record.textOf("outcome")}.") + lines).joinToString("\n")
    }

    private fun helper(
        tool: Tool,
        depth: Int,
    ): String? {
        val entries = helpers[tool.callId].orEmpty()
        if (entries.isEmpty()) return null
        if (depth >= DEEPEST) return "_(${entries.size} nested sub-agent messages omitted)_"
        val sections = entries.map { section(it, depth + 1) }.filter { it.isNotEmpty() }
        if (sections.isEmpty()) return null
        val quoted = sections.joinToString("\n\n").split("\n").joinToString("\n") { if (it.isEmpty()) ">" else "> $it" }
        return "Sub-agent:\n\n$quoted"
    }

    private fun prose(
        text: String,
        instead: String,
    ) = TranscriptClipping.prose(text.trimmedEnd()).ifEmpty { instead }

    private fun large(
        title: String,
        depth: Int,
    ) = "${heading(LARGE, depth)} $title\n\n"

    private fun small(
        title: String,
        depth: Int,
    ) = "${heading(SMALL, depth)} $title\n\n"

    /** Smaller for helper agents, so their work never looks like the chat's own. */
    private fun heading(
        level: Int,
        depth: Int,
    ) = "#".repeat(minOf(SMALLEST, level + depth))

    private companion object {
        const val EMPTY_MESSAGE = "_(empty message)_"
        const val QUIET = "Provider notice"
        const val LARGE = 2
        const val SMALL = 3
        const val SMALLEST = 6

        /** It also ends a helper that says it was started by itself. */
        const val DEEPEST = 3
        const val SHORTEST_VALUE = 8
        const val LAST_TIME = 8.64e15
        val HANDED_WORK =
            with(TranscriptPatterns) {
                Regex("""^\[Zeros] Work you handed on is over:\n- [^$SPACES]{1,512}: (?:completed|failed)(?:\n|\z)""")
            }
    }
}
