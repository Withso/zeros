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

/** A title or saved preview may already have been cut short before the closing tag. */
internal val String.isHandoffPreview: Boolean get() = startsWith("${Handoff.OPEN} from=")

// The quoted conversation can itself contain a closing tag.
private fun String.handoffEnd(): Int {
    if (!startsWith("${Handoff.OPEN} ") && !startsWith("${Handoff.OPEN}>")) return 0
    val end = lastIndexOf(Handoff.END)
    return if (end < 0) 0 else end + Handoff.END.length
}

internal fun String.withoutHandoff(): String = substring(handoffEnd())

internal fun String.handoff(): Handoff? = handoffEnd().takeIf { it > 0 }?.let { Handoff(substring(0, it)) }
