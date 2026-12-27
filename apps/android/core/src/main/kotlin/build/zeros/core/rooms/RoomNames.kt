package build.zeros.core.rooms

import build.zeros.core.CloudClient
import build.zeros.core.CloudFailure
import kotlinx.coroutines.delay
import kotlin.time.Duration.Companion.seconds

/** Finds a name for a new session, as the Mac does: from what the person wrote first. */
internal class RoomNames(
    private val client: CloudClient,
) {
    /** Null when there is nothing to name it by. A second request has its own ID, so it isn't answered like the first. */
    suspend fun name(
        chatId: String,
        messageId: String,
        words: String,
    ): String? {
        if (words.isBlank()) return null
        val prompt = compactPrompt(words)
        for (id in listOf(messageId, "$messageId#2")) {
            if (id != messageId) delay(PAUSE)
            try {
                client.title(chatId, id, prompt)?.let(::usableTitle)?.let { return it }
            } catch (failure: CloudFailure) {
                if (failure.reason == CloudFailure.Reason.SignIn) return null
                if (failure.reason != CloudFailure.Reason.Unreachable) break
            }
        }
        return openingWords(words)
    }

    private companion object {
        val PAUSE = 2.seconds
    }
}

private const val LONGEST_PROMPT = 500
private const val PROMPT_START = 400
private const val PROMPT_END = 100

/** What the server takes at most. What it is about stands at the beginning, and what to do often at the end. */
internal fun compactPrompt(words: String): String {
    val points = words.trimmed().points()
    if (points.size <= LONGEST_PROMPT) return points.asText()
    return (points.take(PROMPT_START) + points.takeLast(PROMPT_END)).asText()
}

private const val QUOTES = "\"'`“”‘’"
private const val ENDS = "$QUOTES.!?:…"
private val EXCUSE =
    Regex(
        "^(error\\b|fatal\\b|failed to\\b|(user )?authentication (failed|error)\\b|unauthori[sz]ed\\b|" +
            "please (sign|log) in\\b|request (failed|timed out|timeout)\\b|" +
            "connection (closed|failed|refused|reset)\\b)",
        RegexOption.IGNORE_CASE,
    )

/** What a model answered, as a name. Null when it isn't one. */
internal fun usableTitle(answer: String): String? {
    val line = answer.trimmed().substringBefore('\n').removeSuffix("\r")
    val title = line.trimStart { it in QUOTES }.trimEnd { it in ENDS }.trimmed()
    if (EXCUSE.containsMatchIn(title)) return null
    val words = title.words().take(MOST_WORDS)
    val name = words.joinToString(" ")
    val isName =
        words.size >= FEWEST_WORDS &&
            name.points().size <= LONGEST_TITLE &&
            words.all { it.hasLetterOrNumber } &&
            name.points().none { it.isControl || it.isFormat || it in BRACKETS }
    return name.takeIf { isName }
}

private const val FEWEST_WORDS = 3
private const val MOST_WORDS = 5
private const val LONGEST_TITLE = 80
private val BRACKETS = "<>[]{}*`".map { it.code }

private const val MOST_OPENING_WORDS = 6
private const val LONGEST_OPENING = 60
private const val OPENING_ENDS = "\"'“”‘’.!?:;,…"
private const val SIGNS = "`*_#>"
private const val NON_JOINER = 0x200C
private const val JOINER = 0x200D
private val ADDRESS = Regex("[a-z][a-z0-9+.-]*://", RegexOption.IGNORE_CASE)

/**
 * The first words of what the person wrote, for when the server has no name. A link can carry a secret, and signs that
 * nobody sees can turn a name around, so both stay out. Joiners stay, because some scripts need them.
 */
internal fun openingWords(text: String): String? {
    for (line in text.split('\n')) {
        val words =
            line
                .without { it.isFormat && !it.isJoiner }
                .words()
                .filterNot { word -> ADDRESS.containsMatchIn(word.without { it.isJoiner }) }
                .joinToString(" ")
                .points()
                .map { if (it.isControl) ' '.code else it }
                .asText()
                .filterNot { it in SIGNS }
                .words()
                .filter { it.hasLetterOrNumber }
                .take(MOST_OPENING_WORDS)
        val title = words.joinToString(" ").trimEnd { it in OPENING_ENDS }.trimmed()
        if (title.isEmpty()) continue
        val points = title.points()
        return if (points.size > LONGEST_OPENING) points.take(LONGEST_OPENING - 1).asText() + "…" else title
    }
    return null
}

/** What counts as space on the Mac. The phone's own rules differ by Android version. */
private val Char.isSpace: Boolean
    get() =
        this in '\u0009'..'\u000D' ||
            this in " \u00A0\u1680\u2028\u2029\u202F\u205F\u3000\uFEFF" ||
            this in '\u2000'..'\u200A'

private fun String.trimmed(): String = trim { it.isSpace }

private fun String.words(): List<String> {
    val words = mutableListOf<String>()
    var start = 0
    for (end in 0..length) {
        if (end < length && !this[end].isSpace) continue
        if (end > start) words += substring(start, end)
        start = end + 1
    }
    return words
}

private fun String.points(): List<Int> {
    val points = ArrayList<Int>(length)
    var at = 0
    while (at < length) {
        val point = codePointAt(at)
        points += point
        at += Character.charCount(point)
    }
    return points
}

private fun List<Int>.asText(): String = buildString { this@asText.forEach(::appendCodePoint) }

private fun String.without(isOut: (Int) -> Boolean): String = points().filterNot(isOut).asText()

private val String.hasLetterOrNumber: Boolean get() = points().any { it.isLetterOrNumber }

private val Int.isControl: Boolean get() = Character.getType(this) == Character.CONTROL.toInt()
private val Int.isFormat: Boolean get() = Character.getType(this) == Character.FORMAT.toInt()
private val Int.isJoiner: Boolean get() = this == NON_JOINER || this == JOINER

private val Int.isLetterOrNumber: Boolean
    get() =
        Character.isLetter(this) ||
            when (Character.getType(this).toByte()) {
                Character.DECIMAL_DIGIT_NUMBER, Character.LETTER_NUMBER, Character.OTHER_NUMBER -> true
                else -> false
            }
