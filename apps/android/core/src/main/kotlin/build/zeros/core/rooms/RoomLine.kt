package build.zeros.core.rooms

import build.zeros.core.WireJson
import build.zeros.core.asks.planText
import build.zeros.core.chat.Message
import build.zeros.core.transcripts.withoutHandoff
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** What the lists show of a session's messages. */
@Serializable
internal data class RoomLine(
    /** How far the session was. */
    val revision: Long,
    /** While its agent works or waits: also what isn't finished. */
    val live: String? = null,
    /** Without a turn. What a stopped turn left unfinished isn't worth a word. */
    val settled: String? = null,
    /** When the message came, in milliseconds. */
    val at: Long? = null,
    /** Newest completed turn already accounted for. Null before the first observation, zero for none. */
    val completedAt: Long? = null,
    val isPrompt: Boolean = false,
) {
    companion object {
        /** From the newest [messages], the oldest first. */
        fun of(
            revision: Long,
            messages: List<Message>,
        ): RoomLine {
            var newest: Pair<Message, Shown>? = null
            for (message in messages.asReversed()) {
                val shown = Shown.of(message) ?: continue
                val first = newest ?: (message to shown).also { newest = it }
                if (!shown.isUnfinished) {
                    return RoomLine(
                        revision,
                        first.second.text,
                        shown.text,
                        first.first.createdAt,
                        isPrompt = first.second.isPrompt,
                    )
                }
            }
            return RoomLine(revision, newest?.second?.text, at = (newest?.first ?: messages.lastOrNull())?.createdAt)
        }
    }

    private class Shown(
        val text: String,
        val isUnfinished: Boolean = false,
        val isPrompt: Boolean = false,
    ) {
        companion object {
            /** Null for what isn't for the person: thoughts, the work of helpers, and notes about the machine. */
            fun of(message: Message): Shown? {
                val fields = fields(message.payload) ?: return null
                if (fields.text("display") == "quiet" || !fields.text("parentToolId").isNullOrEmpty()) return null
                val shown =
                    when (message.kind) {
                        "text" -> Shown(fields.words().orEmpty(), isPrompt = fields.text("role") == "user")
                        "tool" -> tool(fields)
                        "question" -> Shown(fields.question().orEmpty())
                        else -> null
                    }
                return shown
                    ?.let {
                        Shown(
                            oneLine(it.text),
                            it.isUnfinished,
                            it.isPrompt,
                        )
                    }?.takeIf { it.text.isNotEmpty() }
            }

            private fun JsonObject.words(): String? {
                val isSaid = text("role") in SAID && text("retracted") != "true" && text("queued") != "true"
                return if (isSaid) visibleText() else null
            }

            private fun tool(fields: JsonObject): Shown? {
                val isUnfinished = fields.text("status") in UNFINISHED
                val input = fields["rawInput"] as? JsonObject
                if (fields.text("toolKind") == "switch_mode") {
                    val plan = fields.planText?.takeIf { isUnfinished } ?: return null
                    return plainLines(plan.take(MOST_READ)).firstOrNull()?.let { Shown(it, isUnfinished = true) }
                }
                val name =
                    input?.question()
                        ?: input
                            ?.text(
                                "description",
                            )?.takeIf { fields.text("toolKind") in DESCRIBED && it.isNotBlank() }
                        ?: input?.takeIf { fields.text("toolKind") == "mcp" && it.text("server") in NAMING }?.title()
                        ?: fields.text("title").orEmpty()
                // An agent names a call before it says what it will do with it.
                if (isUnfinished && name.trim().lowercase() in PLACEHOLDERS) return null
                return Shown(name, isUnfinished)
            }

            private fun JsonObject.title(): String? =
                (this["arguments"] as? JsonObject)?.text("title")?.takeIf { it.isNotBlank() }

            private fun JsonObject.question(): String? {
                val first = (this["questions"] as? JsonArray)?.firstOrNull() as? JsonObject
                return first?.text("prompt") ?: first?.text("question")
            }
        }
    }
}

internal fun fields(payload: String): JsonObject? =
    try {
        WireJson.parseToJsonElement(payload) as? JsonObject
    } catch (_: SerializationException) {
        null
    }

internal fun JsonObject.text(name: String): String? = (this[name] as? JsonPrimitive)?.contentOrNull

internal fun JsonObject.visibleText(): String? {
    val words = text("text")
    if (text("role") != "user") return words
    return text("displayText") ?: if (text("retryText") != null) words else words?.withoutHandoff()
}

private const val LONGEST = 200
private const val FENCE = "```"
private val SPACES = Regex("\\s+")
private val LINE_START = Regex("^\\s*(#{1,6}\\s+|>\\s*|[-*+]\\s+)")
private val LINK = Regex("!?\\[([^\\]]*)]\\([^)]*\\)")
private val MARKS = Regex("\\*\\*|`")
private val SAID = setOf("agent", "assistant", "user")
private val UNFINISHED = setOf("pending", "in_progress")
private val DESCRIBED = setOf("execute", "subagent", "task")

/** Servers whose calls say themselves what they do. */
private val NAMING = setOf("node_repl", "cua_repl", "computer-use")

/** As on the Mac, which leaves such a call out until it has a real name. */
private val PLACEHOLDERS =
    setOf(
        "",
        "agent",
        "bash",
        "edit",
        "editing file",
        "editing files",
        "execute",
        "fetch",
        "fetching url",
        "finding tools",
        "glob",
        "grep",
        "list",
        "list files",
        "multiedit",
        "read",
        "reading file",
        "running shell command",
        "searching for files",
        "searching web",
        "shell",
        "skill",
        "spawn agent",
        "spawn_agent",
        "spawnagent",
        "subagent",
        "task",
        "web search",
        "webfetch",
        "websearch",
        "write",
    )

/** Text as one line. */
internal fun oneLine(text: String): String {
    val line = plainLines(text.take(MOST_READ)).joinToString(" ")
    return if (line.length > LONGEST) line.cut(LONGEST - 1).trimEnd() + "…" else line
}

/** The lines that say something, without the signs that only format them. */
internal fun plainLines(text: String): Sequence<String> =
    text
        .lineSequence()
        .filterNot { it.trimStart().startsWith(FENCE) }
        .map {
            it
                .replace(LINE_START, "")
                .replace(LINK, "$1")
                .replace(MARKS, "")
                .replace(SPACES, " ")
                .trim()
        }.filter { it.isNotEmpty() }

/** An answer can be a whole book, and only its beginning is shown. */
private const val MOST_READ = 4_000

/** At most [length] units long, never with half a character at its end. */
internal fun String.cut(length: Int): String =
    if (this.length <= length) this else take(if (this[length - 1].isHighSurrogate()) length - 1 else length)
