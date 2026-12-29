package build.zeros.core.send

import build.zeros.core.WireJson
import build.zeros.core.transcripts.Handoff
import build.zeros.core.trouble.TurnRecord

internal class EncodedPrompt(
    val body: String,
    val localRetry: LocalRetry? = null,
    val missing: Boolean = false,
)

/** The transcript supplies the private prefix even when the cached message only has the words and files. */
internal fun MessageContent.sideChatRetry(
    history: Handoff?,
    localWords: String?,
    label: String?,
    continuing: Boolean,
): MessageContent {
    val original = bubble?.retryText ?: text
    val request = localWords ?: original
    val shown = label ?: text
    return copy(
        text = shown,
        handoff = history,
        isContinuation = continuing,
        parts = if (request == original) parts else listOf(PromptPart.Text(request)) + parts.withoutWords(original),
        // The original tiles tell the fitter where a review reply can be shortened on a model retry.
        draft = draft.takeIf { label == null || parts.any { it is PromptPart.Resource } },
        bubble =
            (bubble ?: PromptBubble()).copy(
                retryText = request,
                displayText = shown,
                segments = bubble?.segments?.takeIf { label == null },
            ),
    )
}

/** The worker saves displayText as the message and retryText for editing it on any device. */
internal fun PromptBody.encodedWithHandoff(
    content: MessageContent,
    limit: Int,
): EncodedPrompt {
    val handoff = content.handoff
    val words = bubble?.retryText ?: content.text
    if (handoff == null) {
        val body = encodedWithComments(content, limit)
        if (bubble?.retryText == null || body.encodeToByteArray().size <= limit) return EncodedPrompt(body)
        return EncodedPrompt(
            copy(bubble = bubble.copy(retryText = null)).encodedWithComments(content, limit),
            LocalRetry(userMessageId, null, words),
        )
    }
    val visible = bubble ?: PromptBubble()
    val preamble = if (content.isContinuation) TurnRecord.CONTINUATION else ""
    val rest = prompt.withoutWords(words)

    fun request(
        prefix: String,
        retry: Boolean = true,
    ) = copy(
        prompt = listOf(PromptPart.Text(preamble + prefix + words)) + rest,
        bubble =
            visible.copy(
                retryText = if (retry) preamble + prefix + words else null,
                displayText = visible.displayText ?: content.text,
            ),
    )

    fun body(
        prefix: String,
        retry: Boolean = true,
    ) = WireJson.encodeToString(request(prefix, retry))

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

    fun local(
        body: String,
        prefix: String,
    ) = EncodedPrompt(
        body,
        LocalRetry(
            userMessageId,
            handoff.copy(prefix = prefix),
            words.takeUnless {
                it == content.text
            },
            content.isContinuation,
        ),
    )
    val prefix = handoff.fitting(once)
    if (prefix != null) return local(body(prefix, retry = false), prefix)

    // Even the shortest history needs room, so fit review replies against the complete request.
    val shortest = handoff.prefix.substringBefore('\n') + Handoff.OMITTED + "\n" + Handoff.END
    for (history in listOf(handoff.prefix, shortest)) {
        val fitted = request(history, retry = false).encodedWithComments(content, limit)
        if (fitted.encodeToByteArray().size <= limit) return local(fitted, history)
    }
    return EncodedPrompt(WireJson.encodeToString(this), missing = true)
}

private fun List<PromptPart>.withoutWords(words: String): List<PromptPart> =
    if (words.isNotEmpty() && firstOrNull() == PromptPart.Text(words)) drop(1) else this

private fun Handoff.fitting(bytes: Int): String? {
    if (bytes <= 0) return null
    if (prefix.jsonBytes() <= bytes) return prefix
    val startMarker = "\nhandoff transcript\n\n---\n\n"
    val marker = prefix.indexOf(startMarker)
    val first = if (marker >= 0) marker + startMarker.length else prefix.indexOf("\n##") + 1
    val head = prefix.take(first)
    val end = Handoff.OMITTED + "\n" + Handoff.END
    val room = bytes - head.jsonBytes() - end.jsonBytes()
    if (first == 0 || room < 0) {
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
