package build.zeros.core.send

import build.zeros.core.WireJson
import build.zeros.core.transcripts.Handoff

internal class EncodedPrompt(
    val body: String,
    val localRetry: Handoff? = null,
    val missing: Boolean = false,
)

/** The worker saves displayText as the message and retryText for editing it on any device. */
internal fun PromptBody.encodedWithHandoff(
    content: MessageContent,
    limit: Int,
): EncodedPrompt {
    val handoff = content.handoff ?: return EncodedPrompt(WireJson.encodeToString(this))
    val words = content.text
    val visible = bubble ?: PromptBubble(displayText = words)
    val first = prompt.firstOrNull() as? PromptPart.Text
    val rest = if (words.isNotEmpty() && first?.text == words) prompt.drop(1) else prompt

    fun body(
        prefix: String,
        retry: Boolean = true,
    ) = WireJson.encodeToString(
        copy(
            prompt = listOf(PromptPart.Text(prefix + words)) + rest,
            bubble =
                visible.copy(
                    retryText = if (retry) prefix + words else null,
                    displayText =
                        visible.displayText ?: words,
                ),
        ),
    )

    // Both copies are JSON strings. Measure after mentions, file references and inline resources are final.
    val room = limit - body("").encodeToByteArray().size
    val shared = handoff.fitting(room / 2)
    if (shared == handoff.prefix) return EncodedPrompt(body(shared))
    // Give up the optional retry copy before cutting into the answer the person asked about.
    val held =
        handoff.prefix
            .substringAfterLast(
                "\n\n## Assistant\n\n",
                "",
            ).removeSuffix("\n" + Handoff.END)
            .removeSuffix(Handoff.OMITTED)
    if (shared != null && held.isNotEmpty() && shared.endsWith(held + Handoff.OMITTED + "\n" + Handoff.END)) {
        return EncodedPrompt(body(shared))
    }

    // A long question may fit twice (prompt and display), but not a third time in the optional retry field.
    val once = limit - body("", retry = false).encodeToByteArray().size
    val prefix = handoff.fitting(once) ?: return EncodedPrompt(WireJson.encodeToString(this), missing = true)
    return EncodedPrompt(body(prefix, retry = false), handoff.copy(prefix = prefix))
}

private fun Handoff.fitting(bytes: Int): String? {
    if (bytes <= 0) return null
    if (prefix.jsonBytes() <= bytes) return prefix
    val first = prefix.indexOf("\n\n##")
    val head = prefix.substring(0, first + 2)
    val end = Handoff.OMITTED + "\n" + Handoff.END
    val room = bytes - head.jsonBytes() - end.jsonBytes()
    if (first < 0 || room < 0) {
        val short = prefix.substringBefore('\n') + end
        return short.takeIf { it.jsonBytes() <= bytes }
    }
    val transcript = prefix.substring(head.length).removeSuffix("\n" + Handoff.END).removeSuffix(Handoff.OMITTED)
    var low = 0
    var high = minOf(transcript.length, room)
    while (low < high) {
        val size = (low + high + 1) / 2
        if (transcript.takeLast(size).jsonBytes() <= room) low = size else high = size - 1
    }
    val start = transcript.length - low
    val section = transcript.indexOf("\n\n##", maxOf(0, start - 2))
    val from =
        when {
            section >= 0 -> section + 2
            start < transcript.length && transcript[start].isLowSurrogate() -> start + 1
            else -> start
        }
    return head + transcript.substring(from) + end
}

private fun String.jsonBytes(): Int = WireJson.encodeToString(this).encodeToByteArray().size - 2
