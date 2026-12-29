package build.zeros.core.transcripts

import build.zeros.core.composer.AgentChoice
import kotlinx.serialization.Serializable

/** The private beginning of the first prompt, also kept in retryText by the Mac and iPhone. */
@Serializable
@ConsistentCopyVisibility
public data class Handoff internal constructor(
    internal val prefix: String,
    val choice: AgentChoice? = null,
) {
    override fun toString(): String = "Handoff"

    internal companion object {
        const val OPEN = "<context_handoff"
        const val END = "</context_handoff>\n\nUser message:\n"
        const val OMITTED =
            "\n\nEarlier messages were omitted because the conversation exceeded the transcript read limit."
    }
}

internal const val INTRODUCTION =
    "This is a side chat branched from another conversation at the message quoted below. " +
        "The transcript is that conversation up to and including the message, for context only; " +
        "it is not a new request. Answer the user message that follows it."

private const val SIDE = "\" kind=\"side_chat\">"
private const val START = Handoff.OPEN + " from=\""

/** A saved title may have been shortened and its line breaks folded. */
internal val String.isHandoffPreview: Boolean
    get() =
        startsWith(START) &&
            replace('\n', ' ').contains("$SIDE This is a side chat branched from another conversation")

/** With separate display and retry fields the visible suffix determines the boundary, even if it quotes the delimiter. */
internal fun String.handoff(display: String? = null): Handoff? {
    if (!startsWith(START) || !substringBefore('\n').endsWith(SIDE)) return null
    if (display != null) {
        if (length <= display.length || !endsWith(display)) return null
        return substring(0, length - display.length).takeIf { it.endsWith(Handoff.END) }?.let { Handoff(it) }
    }
    // Older rows have only the prompt. Require the introduction and transcript written by the clients.
    if (!startsWith("$INTRODUCTION\n\nBranched from:\n> ", indexOf('\n') + 1)) return null
    val end = indexOf(Handoff.END)
    if (end < 0 || indexOf("\n\nhandoff transcript\n\n---\n\n") !in 1 until end) return null
    return Handoff(substring(0, end + Handoff.END.length))
}

/** A private retry can expand mentions or carry the original request behind a Continue label. */
internal fun String.retryHandoff(display: String): Handoff? {
    if (this == display) return null
    handoff(display)?.let { return it }
    if (!startsWith(START) || !substringBefore('\n').endsWith(SIDE)) return null
    val end = indexOf(Handoff.END)
    return if (end < 0) null else Handoff(substring(0, end + Handoff.END.length))
}

internal fun String.withoutHandoff(display: String? = null): String =
    handoff(display)?.let { substring(it.prefix.length) } ?: this
