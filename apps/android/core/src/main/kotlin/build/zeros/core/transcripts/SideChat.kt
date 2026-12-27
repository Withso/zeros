package build.zeros.core.transcripts

import build.zeros.core.asks.Answered
import build.zeros.core.composer.AgentChoice
import build.zeros.core.transcripts.Handoff.Companion.END
import build.zeros.core.transcripts.Handoff.Companion.OMITTED
import build.zeros.core.transcripts.Handoff.Companion.OPEN
import build.zeros.core.transcripts.TranscriptClipping.prose
import build.zeros.core.turns.Asked
import build.zeros.core.turns.Box
import build.zeros.core.turns.ChatPage
import build.zeros.core.turns.Decided
import build.zeros.core.turns.Group
import build.zeros.core.turns.Helper
import build.zeros.core.turns.Helpers
import build.zeros.core.turns.Said
import build.zeros.core.turns.Step
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

/** Take the page the person saw, even if more of the conversation arrives while it is being written. */
public suspend fun ChatPage.sideChat(
    answerId: String,
    title: String,
    choice: AgentChoice?,
    hasOlder: Boolean,
): Handoff? =
    withContext(Dispatchers.Default) {
        val end = items.indexOfFirst { it.id == answerId }
        val answer = items.getOrNull(end) as? Said ?: return@withContext null
        if (!answer.isAnswer || answer.isBeingWritten) return@withContext null
        val sections = ArrayDeque<String>()
        var length = 0
        var omitted = hasOlder
        var steps = 0
        for (index in end downTo 0) {
            ensureActive()
            val section =
                when (val item = items[index]) {
                    is Asked -> {
                        val files = item.attachments.joinToString(", ") { it.name }
                        val words = item.text.ifEmpty { "_(empty message)_" }
                        "## User\n\n" + prose(words) + if (files.isEmpty()) "" else "\n\nAttachments: " + prose(files)
                    }

                    is Said -> {
                        "## Assistant\n\n" + prose(item.text)
                    }

                    is Group -> {
                        val recent = item.steps.takeLast(RECENT - steps)
                        steps += recent.size
                        recent.joinToString("\n\n") { it.section() }
                    }

                    is Helpers -> {
                        item.helpers.joinToString("\n\n") {
                            val report = (it.line as? Helper.Line.Said)?.text
                            "### Tool · Helper: " + it.name + report?.let { words -> "\n\n" + prose(words) }.orEmpty()
                        }
                    }

                    is Decided -> {
                        val questions = (item.answered as? Answered.Questions)?.items ?: continue
                        val replies =
                            questions.mapNotNull {
                                val reply = it.answer?.takeUnless { _ -> it.isSecret } ?: return@mapNotNull null
                                "- ${prose(it.question)} → ${prose(reply)}"
                            }
                        if (replies.isEmpty()) continue
                        "### Question\n\n" + replies.joinToString("\n")
                    }

                    else -> {
                        continue
                    }
                }
            if (section.isBlank()) continue
            if (length + section.length > MOST_CONTEXT) {
                omitted = true
                break
            }
            sections.addFirst(section)
            length += section.length + 2
        }
        val words = answer.text.trim().replace(MANY_LINES, "\n\n")
        val quote = if (words.length <= QUOTE) words else TranscriptClipping.start(words, QUOTE - 1).trimEnd() + "…"
        val prefix =
            buildString {
                appendLine("""$OPEN from="${title.replace('"', '\'')}" kind="side_chat">""")
                appendLine(
                    "This is a side chat branched from another conversation at the message quoted below. " +
                        "The transcript is that conversation up to and including the message, for context only; " +
                        "it is not a new request. Answer the user message that follows it.",
                )
                appendLine()
                appendLine("Branched from:")
                appendLine(quote.lines().joinToString("\n") { "> $it" })
                appendLine()
                append("# $title\n\nhandoff transcript\n\n---\n\n")
                append(sections.joinToString("\n\n").trimEnd())
                if (omitted) append(OMITTED)
                append('\n')
                append(END)
            }
        Handoff(prefix, choice)
    }

private fun Step.section(): String {
    val words = boxes.filterIsInstance<Box.Words>().firstOrNull()?.text ?: subject.orEmpty()
    if (kind == Step.Kind.Thought) return "### Thinking\n\n" + prose(words)
    if (kind == Step.Kind.Said) return "## Assistant\n\n" + prose(words)
    val name = title ?: listOfNotNull(kind.name, subject).joinToString(" ")
    val status =
        when (state) {
            Step.State.Running -> " — in progress"
            Step.State.Failed -> " — failed"
            Step.State.Stopped -> " — stopped"
            Step.State.Done -> ""
        }
    return buildString {
        append("### Tool · ${prose(name)}$status")
        for (box in boxes) {
            when (box) {
                is Box.Command -> append("\n\nInput:\n" + TranscriptClipping.block(box.text))
                is Box.Input -> append("\n\nInput:\n" + TranscriptClipping.block(box.text))
                is Box.Output -> append("\n\nOutput:\n" + output(box.text))
                is Box.Error -> append("\n\nOutput:\n" + output(box.text))
                is Box.Change -> box.path?.let { append("\n\nFile: $it") }
                else -> Unit
            }
        }
    }
}

private fun output(text: String): String {
    val start = (text.length - OUTPUT).coerceAtLeast(0)
    val tail = if (start == 0) text else "…\n" + text.substring(if (text[start].isLowSurrogate()) start + 1 else start)
    return TranscriptClipping.block(tail, clipped = { it })
}

private const val QUOTE = 600
private const val RECENT = 20
private const val OUTPUT = 2_000
private val MANY_LINES = Regex("\\n{3,}")

// The prompt and retryText each carry a copy, even before the JSON overhead.
private const val MOST_CONTEXT = 128 * 1024
