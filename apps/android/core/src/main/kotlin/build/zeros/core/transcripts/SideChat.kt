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
): Handoff? = handoff(answerId, title, choice, hasOlder)

/** A failed turn can end with the person's question and no answer. */
public suspend fun ChatPage.continueChat(
    title: String,
    choice: AgentChoice?,
    hasOlder: Boolean,
): Handoff? = handoff(null, title, choice, hasOlder)

private suspend fun ChatPage.handoff(
    answerId: String?,
    title: String,
    choice: AgentChoice?,
    hasOlder: Boolean,
): Handoff? =
    withContext(Dispatchers.Default) {
        val end = if (answerId == null) items.lastIndex else items.indexOfFirst { it.id == answerId }
        val anchor =
            if (answerId == null) {
                items.asReversed().firstNotNullOfOrNull {
                    when (it) {
                        is Asked -> it.text
                        is Said -> it.text
                        else -> null
                    }
                } ?: return@withContext null
            } else {
                val answer = items.getOrNull(end) as? Said ?: return@withContext null
                if (!answer.isAnswer || answer.isBeingWritten) return@withContext null
                answer.text
            }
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
                        val body = if (index == end) words else prose(words)
                        "## User\n\n" + body + if (files.isEmpty()) "" else "\n\nAttachments: " + prose(files)
                    }

                    is Said -> {
                        "## Assistant\n\n" + item.text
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
                if (index == end) {
                    val start = section.length - MOST_CONTEXT
                    val offset = if (section[start].isLowSurrogate()) start + 1 else start
                    val author = section.substringBefore('\n')
                    sections.addFirst("$author\n\n…" + section.substring(offset))
                }
                omitted = true
                break
            }
            sections.addFirst(section)
            length += section.length + 2
        }
        val words = anchor.trim().replace(MANY_LINES, "\n\n")
        val quote = if (words.length <= QUOTE) words else TranscriptClipping.start(words, QUOTE - 1).trimEnd() + "…"
        val prefix =
            buildString {
                appendLine("""$OPEN from="${title.replace('"', '\'')}" kind="side_chat">""")
                appendLine(INTRODUCTION)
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
